/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Per-file review sessions for AI edits: hunks, Keep/Undo, persistence, rendering.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { createHash } from 'crypto';
import type { IPendingEdits, PendingHunk } from '../services';
import type { PendingFileEdit } from '../shared/protocol';
import { computeHunks, countChanges, foldAccept, foldEdit, applyReject, norm, type Hunk } from './hunks';
import { stripBom, unsafeEncoding, unsafeToReview } from './encoding';
import { openDoc, openText, readBytes, readCurrent, restoreDocument, takeSnapshot, writeDocument, deleteOnDisk } from './fileOps';
import { bytesFor, type Snapshot } from './snapshot';

const ORIGINAL_SCHEME = 'open-cursor-original';
/** CodeLens titles show the real shortcut: Cmd on macOS, Ctrl elsewhere. */
const MOD = process.platform === 'darwin' ? '⌘' : 'Ctrl+';
const STATE_KEY = 'openCursor.pendingEdits.v1';
/** Originals longer than this live in a file, not in workspaceState. */
const BIG_ORIGINAL = 200_000;

export interface IPendingEditsInternal extends IPendingEdits {
	/** Drops review state without touching file content. Checkpoint restore uses it. */
	forget(uris: readonly vscode.Uri[]): void;
	/**
	 * Keeps one inline edit and leaves every other pending change up for review. `without` gets the document's text and
	 * returns it with the edit taken out, or undefined when it cannot find the edit; then all of it stays pending.
	 * With `alone`, no other inline edit is part of the review, so unless an agent joined in the whole review ends.
	 */
	acceptEdit(uri: vscode.Uri, without: (text: string) => string | undefined, alone: boolean): Promise<void>;
}

interface Session {
	uri: vscode.Uri;
	key: string;
	original: string;
	existed: boolean;
	deleted: boolean;
	current: string;
	source: 'agent' | 'inline';
	/** True once an agent wrote to the file, whatever wrote to it last. */
	fromAgent: boolean;
	chatId?: string;
	/** The file as it was when the review began, for bringing it back after a deletion. */
	snapshot?: Snapshot;
	hunks: Hunk[];
	timer?: ReturnType<typeof setTimeout>;
}

interface PersistedSession {
	uri: string;
	original: string;
	/** Name of a file in the storage folder that holds a large original. */
	file?: string;
	/** Name of a file in the storage folder with the bytes that bring a deleted file back. */
	raw?: string;
	existed: boolean;
	deleted: boolean;
	source: 'agent' | 'inline';
	chatId?: string;
}

type UriArg = string | vscode.Uri | undefined;

export function createPendingEdits(ctx: vscode.ExtensionContext): IPendingEditsInternal {
	const sessions = new Map<string, Session>();
	const onDidChange = new vscode.EventEmitter<void>();
	const originalChanged = new vscode.EventEmitter<vscode.Uri>();
	const lensChanged = new vscode.EventEmitter<void>();
	const disposables: vscode.Disposable[] = [onDidChange, originalChanged, lensChanged];

	let chain: Promise<unknown> = Promise.resolve();
	const excl = <T>(fn: () => Promise<T>): Promise<T> => {
		const p = chain.then(fn);
		chain = p.then(() => undefined, () => undefined);
		return p;
	};

	// When the forked workbench provides these commands it draws the diff UI itself and we skip decorations and CodeLens.
	let coreAvailable = false;
	const coreReady = Promise.resolve(vscode.commands.getCommands(false)).then(cmds => {
		coreAvailable = cmds.includes('_openCursor.diff.set');
	}, () => undefined);

	const keyOf = (uri: vscode.Uri) => uri.toString();

	async function refreshCurrent(s: Session): Promise<void> {
		if (s.deleted) {
			s.current = '';
			return;
		}
		const cur = await readCurrent(s.uri);
		if (cur !== undefined) {
			s.current = cur;
		}
	}

	function recompute(s: Session): void {
		s.hunks = s.deleted ? [] : computeHunks(s.original, s.current);
	}

	function toPending(h: Hunk): PendingHunk {
		return { id: h.id, startLine: h.curStart, addedCount: h.curCount, removedLines: h.removedLines };
	}

	function stats(s: Session): { added: number; removed: number } {
		if (s.deleted) {
			const lines = s.original.split('\n');
			if (lines[lines.length - 1] === '') {
				lines.pop();
			}
			return { added: 0, removed: lines.length };
		}
		return countChanges(s.hunks);
	}

	function sessionList(): Session[] {
		return [...sessions.values()];
	}

	let persistTimer: ReturnType<typeof setTimeout> | undefined;
	let lastPersisted = new Map<string, Omit<PersistedSession, 'file'>>();
	let storedFiles = new Set<string>();
	const storedRaw = new Map<string, Uint8Array>();
	const storeDir = (): vscode.Uri | undefined => {
		const base = ctx.storageUri ?? ctx.globalStorageUri;
		return base ? vscode.Uri.joinPath(base, 'pending-edits') : undefined;
	};
	const fileFor = (key: string, ext: 'txt' | 'bin'): string => `${createHash('sha1').update(key).digest('hex')}.${ext}`;

	let persistChain: Promise<unknown> = Promise.resolve();
	function persistNow(): Promise<void> {
		const run = persistChain.then(persistRun);
		persistChain = run.catch(() => undefined);
		return run;
	}
	async function persistRun(): Promise<void> {
		const list = sessionList();
		// an empty list always writes: restored-then-resolved sessions are not in lastPersisted
		const same = list.length > 0 && list.length === lastPersisted.size && list.every(s => {
			const p = lastPersisted.get(s.key);
			return !!p && p.original === s.original && p.existed === s.existed && p.deleted === s.deleted && p.source === s.source && p.chatId === s.chatId;
		});
		if (same) { return; }
		const snap = list.map(s => ({ uri: s.key, original: s.original, existed: s.existed, deleted: s.deleted, source: s.source, chatId: s.chatId }));
		lastPersisted = new Map(snap.map(p => [p.uri, p]));
		const raws = new Map<string, Uint8Array>();
		for (const s of list) {
			const bytes = s.deleted ? bytesFor(s.original, s.snapshot) : undefined;
			if (bytes && Buffer.compare(bytes, Buffer.from(s.original, 'utf8')) !== 0) { raws.set(s.key, bytes); }
		}
		const dir = storeDir();
		const data: PersistedSession[] = [];
		const used = new Set<string>();
		for (const p of snap) {
			const bytes = raws.get(p.uri);
			let raw: string | undefined;
			if (bytes && dir) {
				const file = fileFor(p.uri, 'bin');
				const stored = storedRaw.get(file);
				try {
					if (!stored || Buffer.compare(stored, bytes) !== 0) {
						await vscode.workspace.fs.createDirectory(dir);
						await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, file), bytes);
						storedRaw.set(file, bytes);
					}
					used.add(file);
					raw = file;
				} catch { /* after a reload, Undo brings the text back with plain line endings */ }
			}
			if (p.original.length <= BIG_ORIGINAL) { data.push(raw ? { ...p, raw } : p); continue; }
			if (!dir) { continue; }
			const file = fileFor(p.uri, 'txt');
			try {
				await vscode.workspace.fs.createDirectory(dir);
				await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, file), Buffer.from(p.original, 'utf8'));
				used.add(file);
				data.push({ ...p, original: '', file, raw });
			} catch { /* cannot store it; this session just will not survive a reload */ }
		}
		await ctx.workspaceState.update(STATE_KEY, data.length ? data : undefined);
		if (dir) {
			for (const f of storedFiles) {
				if (used.has(f)) { continue; }
				storedRaw.delete(f);
				try { await vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, f)); } catch { /* already gone */ }
			}
		}
		storedFiles = used;
	}
	function persistSoon(): void {
		clearTimeout(persistTimer);
		persistTimer = setTimeout(() => { void persistNow().catch(() => undefined); }, 300);
	}

	function changed(s?: Session): void {
		if (s) {
			originalChanged.fire(originalUri(s.uri));
		}
		persistSoon();
		scheduleRender();
		onDidChange.fire();
	}

	function endSession(s: Session): void {
		if (sessions.get(s.key) !== s) {
			return;
		}
		clearTimeout(s.timer);
		sessions.delete(s.key);
		changed(s);
	}

	/** Recomputes hunks. The review ends once original equals current, except for deleted files. */
	function settle(s: Session): void {
		recompute(s);
		if (!s.deleted && s.original === s.current) {
			endSession(s);
		} else {
			changed(s);
		}
	}

	function originalUri(uri: vscode.Uri): vscode.Uri {
		return vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: uri.path, query: encodeURIComponent(uri.toString()) });
	}

	async function statType(uri: vscode.Uri): Promise<vscode.FileType | undefined> {
		try {
			return (await vscode.workspace.fs.stat(uri)).type;
		} catch {
			return undefined;
		}
	}

	/** CLI agents write files without the checks our own tools make first. Throws when Undo could only damage the file. */
	async function assertReviewable(uri: vscode.Uri, newContent: string, before: string | undefined): Promise<void> {
		const bytes = await readBytes(uri);
		const doc = bytes && await openDoc(uri);
		const why = doc && unsafeToReview(bytes, newContent, doc.encoding, before);
		if (why) {
			throw new Error(`Changes to this file cannot be reviewed because ${why}.`);
		}
	}

	async function applyContent(uri: vscode.Uri, newContent: string, source: 'agent' | 'inline', chatId?: string, originalOverride?: string | null, expectedBefore?: string | null) {
		return excl(async () => {
			const key = keyOf(uri);
			let s = sessions.get(key);
			const snapshot = s ? undefined : await takeSnapshot(uri);
			if (expectedBefore !== undefined) {
				// the caller built newContent from expectedBefore (null = file must not exist)
				const live = await readCurrent(uri);
				const same = expectedBefore === null ? live === undefined : live === norm(expectedBefore);
				if (!same) {
					throw new Error('The file changed since it was read. Read it again and retry.');
				}
			} else if (source === 'agent') {
				const before = s ? undefined : originalOverride === undefined ? await readCurrent(uri) : originalOverride ?? undefined;
				await assertReviewable(uri, newContent, before);
			}
			if (!s) {
				const cur = await readCurrent(uri);
				if (cur === undefined && originalOverride === undefined && (await statType(uri)) !== undefined) {
					throw new Error('The existing file cannot be read as text, so it was not overwritten.');
				}
				if (originalOverride !== undefined) {
					// a CLI agent already changed the file on disk, so review against the caller's original
					const original = norm(stripBom(originalOverride ?? ''));
					const was = originalOverride === null ? undefined : { bytes: Buffer.from(originalOverride, 'utf8'), text: original, utf8: true };
					s = { uri, key, original, existed: originalOverride !== null, deleted: false, current: cur ?? '', source, fromAgent: false, chatId, snapshot: was, hunks: [] };
				} else {
					s = { uri, key, original: cur ?? '', existed: cur !== undefined, deleted: false, current: cur ?? '', source, fromAgent: false, chatId, snapshot, hunks: [] };
				}
			} else {
				s.source = source;
				s.chatId = chatId ?? s.chatId;
			}
			await writeDocument(uri, newContent);
			s.deleted = false;
			s.fromAgent ||= source === 'agent';
			s.current = norm(newContent);
			sessions.set(key, s);
			settle(s);
			const st = sessions.has(key) ? stats(s) : { added: 0, removed: 0 };
			return { ...st, isNew: !s.existed };
		});
	}

	async function deleteFile(uri: vscode.Uri, chatId?: string): Promise<void> {
		return excl(async () => {
			const key = keyOf(uri);
			let s = sessions.get(key);
			if (s && !s.existed) {
				endSession(s);
				await deleteOnDisk(uri);
				return;
			}
			if (!s) {
				const cur = await readCurrent(uri);
				if (cur === undefined) {
					throw new Error((await statType(uri)) === undefined ? 'File not found.' : 'The file cannot be read as text, so it was not deleted.');
				}
				s = { uri, key, original: cur, existed: true, deleted: false, current: cur, source: 'agent', fromAgent: true, chatId, hunks: [] };
			}
			s.snapshot ??= await takeSnapshot(uri);
			s.deleted = true;
			s.current = '';
			sessions.set(key, s);
			await deleteOnDisk(uri);
			settle(s);
		});
	}

	function getFiles(): PendingFileEdit[] {
		return sessionList().map(s => {
			const st = stats(s);
			return {
				uri: s.key,
				path: vscode.workspace.asRelativePath(s.uri, false),
				added: st.added,
				removed: st.removed,
				isNew: s.existed ? undefined : true,
				deleted: s.deleted ? true : undefined,
				chatId: s.chatId,
			};
		});
	}

	function getHunks(uri: vscode.Uri): PendingHunk[] {
		return sessions.get(keyOf(uri))?.hunks.map(toPending) ?? [];
	}

	async function acceptFileInner(s: Session): Promise<void> {
		endSession(s);
	}

	async function rejectFileInner(s: Session): Promise<void> {
		if (!s.existed) {
			await deleteOnDisk(s.uri);
		} else {
			await restoreDocument(s.uri, s.original, bytesFor(s.original, s.snapshot));
		}
		endSession(s);
	}

	function acceptHunk(uri: vscode.Uri, hunkId: string): Promise<void> {
		return excl(async () => {
			const s = sessions.get(keyOf(uri));
			if (!s) {
				return;
			}
			if (s.deleted) {
				return acceptFileInner(s);
			}
			await refreshCurrent(s);
			recompute(s);
			const h = s.hunks.find(x => x.id === hunkId);
			if (!h) {
				return;
			}
			s.original = foldAccept(s.original, h);
			// a new file with a kept part stays: undoing the rest must not delete it
			s.existed ||= s.original !== '';
			settle(s);
		});
	}

	function acceptEdit(uri: vscode.Uri, without: (text: string) => string | undefined, alone: boolean): Promise<void> {
		return excl(async () => {
			const s = sessions.get(keyOf(uri));
			if (!s || s.deleted) {
				return;
			}
			if (alone && !s.fromAgent) {
				return acceptFileInner(s);
			}
			const text = (await openDoc(uri))?.getText();
			const base = text === undefined ? undefined : without(text);
			// a file the agent created is one change as a whole
			if (text === undefined || base === undefined || !s.existed) {
				return;
			}
			s.current = norm(text);
			s.original = foldEdit(s.original, norm(base), s.current);
			settle(s);
		});
	}

	function rejectHunk(uri: vscode.Uri, hunkId: string): Promise<void> {
		return excl(async () => {
			const s = sessions.get(keyOf(uri));
			if (!s) {
				return;
			}
			if (s.deleted) {
				return rejectFileInner(s);
			}
			await refreshCurrent(s);
			recompute(s);
			const h = s.hunks.find(x => x.id === hunkId);
			if (!h) {
				return;
			}
			const next = applyReject(s.current, h);
			if (!s.existed && next === s.original) {
				return rejectFileInner(s);
			}
			await writeDocument(s.uri, next);
			s.current = next;
			settle(s);
		});
	}

	function acceptFile(uri: vscode.Uri): Promise<void> {
		return excl(async () => {
			const s = sessions.get(keyOf(uri));
			if (s) {
				await acceptFileInner(s);
			}
		});
	}

	function rejectFile(uri: vscode.Uri): Promise<void> {
		return excl(async () => {
			const s = sessions.get(keyOf(uri));
			if (s) {
				await rejectFileInner(s);
			}
		});
	}

	/** With a chat id: that chat's changes and inline edits, the same set its review bar shows. */
	const ofChat = (chatId?: string) => sessionList().filter(s => !chatId || !s.chatId || s.chatId === chatId);

	function acceptAll(chatId?: string): Promise<void> {
		return excl(async () => {
			for (const s of ofChat(chatId)) {
				await acceptFileInner(s);
			}
		});
	}

	function rejectAll(chatId?: string): Promise<void> {
		return excl(async () => {
			for (const s of ofChat(chatId)) {
				try {
					await rejectFileInner(s);
				} catch (e) {
					console.error('[open-cursor] rejectFile failed', s.key, e);
				}
			}
		});
	}

	async function openDiff(uri: vscode.Uri): Promise<void> {
		const s = sessions.get(keyOf(uri));
		if (!s) {
			await vscode.window.showTextDocument(uri);
			return;
		}
		const left = originalUri(s.uri);
		const name = uri.path.split('/').pop() ?? uri.path;
		if (s.deleted) {
			await vscode.window.showTextDocument(left);
			return;
		}
		await vscode.commands.executeCommand('vscode.diff', left, uri, `${name} (Original ↔ Current)`);
	}

	function forget(uris: readonly vscode.Uri[]): void {
		for (const uri of uris) {
			const s = sessions.get(keyOf(uri));
			if (s) {
				endSession(s);
			}
		}
	}

	disposables.push(vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, {
		onDidChange: originalChanged.event,
		provideTextDocumentContent(uri) {
			let key = '';
			try { key = decodeURIComponent(uri.query); } catch { /* malformed query, no such session */ }
			return sessions.get(key)?.original ?? '';
		},
	}));

	disposables.push(vscode.workspace.onDidChangeTextDocument(e => {
		const s = sessions.get(keyOf(e.document.uri));
		if (!s || s.deleted || e.contentChanges.length === 0) {
			return;
		}
		clearTimeout(s.timer);
		s.timer = setTimeout(() => {
			void excl(async () => {
				if (sessions.get(s.key) !== s) {
					return;
				}
				s.current = norm(e.document.getText());
				settle(s);
			});
		}, 100);
	}));

	/** Sessions for `uri` itself or, when it was a folder, for anything inside it. */
	const sessionsUnder = (uri: vscode.Uri): Session[] => {
		const k = keyOf(uri);
		const prefix = k.endsWith('/') ? k : k + '/';
		return sessionList().filter(s => s.key === k || s.key.startsWith(prefix));
	};

	disposables.push(vscode.workspace.onDidDeleteFiles(e => {
		for (const uri of e.files) {
			for (const s of sessionsUnder(uri)) {
				if (!s.deleted) {
					endSession(s);
				}
			}
		}
	}));

	disposables.push(vscode.workspace.onDidRenameFiles(e => {
		for (const { oldUri, newUri } of e.files) {
			const from = keyOf(oldUri);
			for (const s of sessionsUnder(oldUri)) {
				if (s.deleted) {
					endSession(s);
					continue;
				}
				// the review follows the file to its new path
				clearTimeout(s.timer);
				sessions.delete(s.key);
				originalChanged.fire(originalUri(s.uri));
				const key = keyOf(newUri) + s.key.slice(from.length);
				s.key = key;
				s.uri = vscode.Uri.parse(key);
				sessions.set(key, s);
				originalChanged.fire(originalUri(s.uri));
				void excl(async () => { await refreshCurrent(s); settle(s); });
			}
		}
	}));

	const sentToCore = new Map<string, string>();
	let renderTimer: ReturnType<typeof setTimeout> | undefined;

	function scheduleRender(): void {
		clearTimeout(renderTimer);
		renderTimer = setTimeout(() => void render(), 0);
	}

	const addedType = vscode.window.createTextEditorDecorationType({
		isWholeLine: true,
		backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
		borderWidth: '0 0 0 3px',
		borderStyle: 'solid',
		borderColor: new vscode.ThemeColor('editorGutter.addedBackground'),
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	const removedType = vscode.window.createTextEditorDecorationType({
		overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
		overviewRulerLane: vscode.OverviewRulerLane.Left,
	});
	disposables.push(addedType, removedType);

	function decorate(editor: vscode.TextEditor, s: Session | undefined): void {
		if (coreAvailable || !s || s.deleted) {
			editor.setDecorations(addedType, []);
			editor.setDecorations(removedType, []);
			return;
		}
		const doc = editor.document;
		const lastLine = Math.max(0, doc.lineCount - 1);
		const added: vscode.Range[] = [];
		const removed: vscode.DecorationOptions[] = [];
		for (const h of s.hunks) {
			if (h.curCount > 0) {
				added.push(new vscode.Range(Math.min(h.curStart, lastLine), 0, Math.min(h.curStart + h.curCount - 1, lastLine), 0));
			}
			if (h.origCount > 0) {
				const line = Math.min(Math.max(0, h.curStart - 1), lastLine);
				const md = new vscode.MarkdownString();
				const shown = h.removedLines.slice(0, 40);
				md.appendCodeblock(shown.join('\n') + (h.removedLines.length > shown.length ? '\n…' : ''), doc.languageId);
				removed.push({
					range: doc.lineAt(line).range,
					hoverMessage: md,
					renderOptions: {
						after: {
							contentText: `− ${h.origCount} line${h.origCount === 1 ? '' : 's'} removed`,
							color: new vscode.ThemeColor('descriptionForeground'),
							fontStyle: 'italic',
							margin: '0 0 0 2em',
						},
					},
				});
			}
		}
		editor.setDecorations(addedType, added);
		editor.setDecorations(removedType, removed);
	}

	async function render(): Promise<void> {
		await coreReady;
		const list = sessionList();
		if (coreAvailable) {
			const live = new Set<string>();
			list.forEach((s, i) => {
				live.add(s.key);
				if (s.deleted) {
					return;
				}
				const hunks = s.hunks.map(toPending);
				const meta = { fileIndex: i, fileCount: list.length };
				const sig = JSON.stringify([hunks, meta]);
				if (sentToCore.get(s.key) !== sig) {
					sentToCore.set(s.key, sig);
					void vscode.commands.executeCommand('_openCursor.diff.set', s.uri, hunks, meta);
				}
			});
			for (const key of [...sentToCore.keys()]) {
				if (!live.has(key) || sessions.get(key)?.deleted) {
					sentToCore.delete(key);
					void vscode.commands.executeCommand('_openCursor.diff.clear', vscode.Uri.parse(key));
				}
			}
		}
		for (const editor of vscode.window.visibleTextEditors) {
			decorate(editor, sessions.get(keyOf(editor.document.uri)));
		}
		lensChanged.fire();
		updateContexts();
	}

	disposables.push(vscode.window.onDidChangeVisibleTextEditors(editors => {
		for (const editor of editors) {
			decorate(editor, sessions.get(keyOf(editor.document.uri)));
		}
	}));

	disposables.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, {
		onDidChangeCodeLenses: lensChanged.event,
		provideCodeLenses(doc) {
			const s = sessions.get(keyOf(doc.uri));
			if (coreAvailable || !s || s.deleted || !s.hunks.length) {
				return [];
			}
			const uri = s.key;
			const last = Math.max(0, doc.lineCount - 1);
			const lenses: vscode.CodeLens[] = [];
			const top = new vscode.Range(0, 0, 0, 0);
			lenses.push(
				new vscode.CodeLens(top, { title: 'Keep File', command: 'openCursor.diff.acceptFile', arguments: [uri] }),
				new vscode.CodeLens(top, { title: 'Undo File', command: 'openCursor.diff.rejectFile', arguments: [uri] }),
				new vscode.CodeLens(top, { title: 'Open Diff', command: 'openCursor.diff.openDiff', arguments: [uri] }),
			);
			for (const h of s.hunks) {
				const line = Math.min(h.curStart, last);
				const r = new vscode.Range(line, 0, line, 0);
				lenses.push(
					new vscode.CodeLens(r, { title: `Keep ${MOD}Y`, command: 'openCursor.diff.acceptHunk', arguments: [uri, h.id] }),
					new vscode.CodeLens(r, { title: `Undo ${MOD}N`, command: 'openCursor.diff.rejectHunk', arguments: [uri, h.id] }),
				);
			}
			return lenses;
		},
	}));

	const ctxCache = new Map<string, boolean>();
	function setCtx(key: string, value: boolean): void {
		if (ctxCache.get(key) !== value) {
			ctxCache.set(key, value);
			void vscode.commands.executeCommand('setContext', key, value);
		}
	}

	function hunkAtCursor(editor: vscode.TextEditor | undefined): { s: Session; h: Hunk } | undefined {
		if (!editor) {
			return undefined;
		}
		const s = sessions.get(keyOf(editor.document.uri));
		if (!s || s.deleted) {
			return undefined;
		}
		const line = editor.selection.active.line;
		const h = s.hunks.find(x => line >= x.curStart && line < x.curStart + Math.max(1, x.curCount));
		return h ? { s, h } : undefined;
	}

	function updateContexts(): void {
		const editor = vscode.window.activeTextEditor;
		const s = editor ? sessions.get(keyOf(editor.document.uri)) : undefined;
		setCtx('openCursor.diff.hasPending', sessions.size > 0);
		setCtx('openCursor.diff.fileHasPending', !!s);
		setCtx('openCursor.diff.cursorInHunk', !!hunkAtCursor(editor));
	}
	disposables.push(
		vscode.window.onDidChangeActiveTextEditor(updateContexts),
		vscode.window.onDidChangeTextEditorSelection(e => {
			if (e.textEditor === vscode.window.activeTextEditor) {
				updateContexts();
			}
		}),
	);

	async function reveal(s: Session, hunk?: Hunk): Promise<void> {
		const editor = await vscode.window.showTextDocument(s.uri, { preserveFocus: false });
		const h = hunk ?? s.hunks[0];
		if (h) {
			const line = Math.min(h.curStart, editor.document.lineCount - 1);
			const pos = new vscode.Position(line, 0);
			editor.selection = new vscode.Selection(pos, pos);
			editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
		}
	}

	function stepFile(dir: 1 | -1): Session | undefined {
		const list = sessionList().filter(s => !s.deleted);
		if (!list.length) {
			return undefined;
		}
		const active = vscode.window.activeTextEditor;
		const idx = active ? list.findIndex(s => s.key === keyOf(active.document.uri)) : -1;
		if (idx === -1) {
			return dir === 1 ? list[0] : list[list.length - 1];
		}
		return list[(idx + dir + list.length) % list.length];
	}

	async function step(dir: 1 | -1): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		const s = editor ? sessions.get(keyOf(editor.document.uri)) : undefined;
		if (editor && s && !s.deleted && s.hunks.length) {
			const line = editor.selection.active.line;
			const inside = s.hunks.findIndex(x => line >= x.curStart && line < x.curStart + Math.max(1, x.curCount));
			const h = dir === 1
				? s.hunks.find(x => x.curStart > line)
				: inside > 0 ? s.hunks[inside - 1] : inside === 0 ? undefined : [...s.hunks].reverse().find(x => x.curStart < line);
			if (h) {
				return reveal(s, h);
			}
		}
		const next = stepFile(dir);
		if (next) {
			await reveal(next, dir === 1 ? next.hunks[0] : next.hunks[next.hunks.length - 1]);
		}
	}

	const toUri = (arg: UriArg): vscode.Uri | undefined => {
		if (typeof arg === 'string') { return vscode.Uri.parse(arg); }
		if (arg) { return arg; }
		return vscode.window.activeTextEditor?.document.uri;
	};
	const reg = (id: string, fn: (...args: any[]) => unknown) => disposables.push(vscode.commands.registerCommand(id, fn));

	reg('openCursor.diff.acceptHunk', async (uri?: UriArg, hunkId?: string) => {
		if (uri && hunkId) { return acceptHunk(toUri(uri)!, hunkId); }
		const at = hunkAtCursor(vscode.window.activeTextEditor);
		if (at) { return acceptHunk(at.s.uri, at.h.id); }
	});
	reg('openCursor.diff.rejectHunk', async (uri?: UriArg, hunkId?: string) => {
		if (uri && hunkId) { return rejectHunk(toUri(uri)!, hunkId); }
		const at = hunkAtCursor(vscode.window.activeTextEditor);
		if (at) { return rejectHunk(at.s.uri, at.h.id); }
	});
	reg('openCursor.diff.acceptFile', async (uri?: UriArg) => { const u = toUri(uri); if (u) { return acceptFile(u); } });
	reg('openCursor.diff.rejectFile', async (uri?: UriArg) => { const u = toUri(uri); if (u) { return rejectFile(u); } });
	reg('openCursor.diff.acceptAll', () => acceptAll());
	reg('openCursor.diff.rejectAll', () => rejectAll());
	reg('openCursor.diff.openDiff', async (uri?: UriArg) => { const u = toUri(uri); if (u) { return openDiff(u); } });
	reg('openCursor.diff.nextFile', async () => { const s = stepFile(1); if (s) { return reveal(s); } });
	reg('openCursor.diff.prevFile', async () => { const s = stepFile(-1); if (s) { return reveal(s); } });
	reg('openCursor.diff.nextHunk', () => step(1));
	reg('openCursor.diff.prevHunk', () => step(-1));

	void (async () => {
		const saved = ctx.workspaceState.get<PersistedSession[]>(STATE_KEY) ?? [];
		for (const p of saved) {
			if (p.file) {
				const dir = storeDir();
				try {
					if (!dir) { continue; }
					p.original = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, p.file))).toString('utf8');
					storedFiles.add(p.file);
				} catch { continue; }
			}
			p.original = stripBom(p.original);
			const uri = vscode.Uri.parse(p.uri);
			let snapshot: Snapshot | undefined;
			if (p.raw) {
				storedFiles.add(p.raw);
				const dir = storeDir();
				const bytes = dir && await readBytes(vscode.Uri.joinPath(dir, p.raw));
				snapshot = bytes && { bytes, text: norm(p.original), utf8: !unsafeEncoding(bytes) };
			}
			const cur = p.deleted ? '' : await readCurrent(uri);
			if (cur === undefined) {
				continue;
			}
			if (!p.deleted && cur === p.original) {
				continue;
			}
			// older versions also saved reviews of files that are not UTF-8
			const disk = p.deleted ? undefined : await readBytes(uri);
			if (disk && unsafeToReview(disk, p.original, openText(uri)?.encoding)) {
				continue;
			}
			const s: Session = { uri, key: p.uri, original: p.original, existed: p.existed, deleted: p.deleted, current: cur, source: p.source, fromAgent: true, chatId: p.chatId, snapshot, hunks: [] };
			recompute(s);
			sessions.set(s.key, s);
		}
		if (sessions.size) {
			onDidChange.fire();
		}
		scheduleRender();
	})();

	disposables.push({ dispose() { clearTimeout(renderTimer); clearTimeout(persistTimer); for (const s of sessions.values()) { clearTimeout(s.timer); } } });
	ctx.subscriptions.push(...disposables);
	updateContexts();

	return {
		onDidChange: onDidChange.event,
		applyContent, deleteFile, getFiles, getHunks,
		acceptHunk, rejectHunk, acceptFile, rejectFile, acceptAll, rejectAll, openDiff,
		forget, acceptEdit,
	};
}
