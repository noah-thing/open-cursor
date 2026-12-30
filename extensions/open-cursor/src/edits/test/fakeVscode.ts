// Import first: a small `vscode` over real files, enough to run pending edits, checkpoints, inline edits and MCP in plain node.
import Module from 'module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// A bundle piped into node runs in the global scope, where a dependency's own `var crypto` would hit a read-only global.
Object.defineProperty(globalThis, 'crypto', { value: globalThis.crypto, writable: true, configurable: true });

type Encoding = 'utf8' | 'utf8bom' | 'windows1252';

export class Uri {
	private constructor(readonly scheme: string, readonly path: string, readonly query = '') {}
	static file(p: string) { return new Uri('file', p); }
	static parse(s: string) { const m = /^([\w-]+):(?:\/\/)?(.*)$/.exec(s)!; return new Uri(m[1], decodeURIComponent(m[2])); }
	static from(c: { scheme: string; path: string; query?: string }) { return new Uri(c.scheme, c.path, c.query); }
	static joinPath(u: Uri, ...p: string[]) { return new Uri(u.scheme, path.posix.join(u.path, ...p)); }
	get fsPath() { return this.path; }
	toString() { return `${this.scheme}://${encodeURI(this.path)}`; }
}

class EventEmitter<T> {
	private readonly fns = new Set<(e: T) => void>();
	readonly event = (fn: (e: T) => void) => { this.fns.add(fn); return { dispose: () => this.fns.delete(fn) }; };
	fire(e: T) { for (const f of [...this.fns]) { f(e); } }
	dispose() { this.fns.clear(); }
}

class Range { constructor(readonly start: number, readonly end: number) {} }

class Doc {
	isDirty = false;
	eol = 1;
	private text = '';
	private disk = '';
	constructor(readonly uri: Uri, public encoding: Encoding) { if (uri.scheme === 'file') { this.reload(); } }
	reload() {
		const bytes = fs.readFileSync(this.uri.fsPath);
		const hex = bytes.toString('hex');
		if (this.isDirty || (this.disk === hex && this.disk !== '')) { return; }
		this.disk = hex;
		if (this.encoding !== 'windows1252') { this.encoding = hex.startsWith('efbbbf') ? 'utf8bom' : 'utf8'; }
		const raw = this.encoding === 'windows1252' ? bytes.toString('latin1') : bytes.toString('utf8').replace(/^\ufeff/, '');
		const crlf = (raw.match(/\r\n/g) ?? []).length;
		this.eol = crlf > (raw.match(/\n/g) ?? []).length - crlf ? 2 : 1;
		this.text = raw.replace(/\r\n|\r|\n/g, this.eol === 2 ? '\r\n' : '\n');
	}
	getText() { return this.text; }
	positionAt(offset: number) { return offset; }
	edit(start: number, end: number, text: string) {
		this.text = this.text.slice(0, start) + text.replace(/\r\n|\n/g, this.eol === 2 ? '\r\n' : '\n') + this.text.slice(end);
		this.isDirty = true;
		changed.fire({ document: this, contentChanges: [{}] });
	}
	async save() {
		if (this.uri.scheme !== 'file') { return false; }
		fs.writeFileSync(this.uri.fsPath, this.encoding === 'windows1252' ? Buffer.from(this.text, 'latin1') : Buffer.from((this.encoding === 'utf8bom' ? '\ufeff' : '') + this.text, 'utf8'));
		this.disk = fs.readFileSync(this.uri.fsPath).toString('hex');
		this.isDirty = false;
		return true;
	}
}

const changed = new EventEmitter<{ document: Doc; contentChanges: unknown[] }>();
const docs = new Map<string, Doc>();
const commands = new Map<string, (...a: any[]) => unknown>();
/** Encodings the user picked, by path. */
export const encodings = new Map<string, Encoding>();
export const run = async (id: string, ...args: unknown[]) => commands.get(id)!(...args);
export const doc = async (p: string) => vscode.workspace.openTextDocument(Uri.file(p));
export const closeAll = () => docs.clear();

class WorkspaceEdit {
	readonly ops: (() => void)[] = [];
	replace(uri: Uri, r: Range, text: string) { this.ops.push(() => docs.get(uri.toString())!.edit(r.start, r.end, text)); }
	deleteFile(uri: Uri) { this.ops.push(() => { fs.rmSync(uri.fsPath, { force: true }); docs.delete(uri.toString()); }); }
}

const nothing = () => ({ dispose() { /* nothing */ } });
const file = (u: Uri) => { if (u.scheme !== 'file') { throw new Error(`No file system for ${u.scheme}`); } return u.fsPath; };
const vscode = {
	Uri, EventEmitter, Range, WorkspaceEdit, RelativePattern: class { /* unused */ },
	EndOfLine: { LF: 1, CRLF: 2 }, FileType: { File: 1, Directory: 2 }, OverviewRulerLane: { Left: 1 }, ProgressLocation: {},
	ThemeColor: class { /* unused */ },
	workspace: {
		get textDocuments() { return [...docs.values()]; },
		async openTextDocument(uri: Uri) {
			const key = uri.toString();
			let d = docs.get(key);
			if (d) { if (uri.scheme === 'file' && fs.existsSync(uri.fsPath)) { d.reload(); } return d; }
			d = new Doc(uri, encodings.get(uri.path) ?? 'utf8');
			docs.set(key, d);
			return d;
		},
		async applyEdit(e: WorkspaceEdit) { e.ops.forEach(op => op()); return true; },
		asRelativePath: (u: Uri) => path.basename(u.path),
		workspaceFolders: undefined, isTrusted: true, onDidChangeWorkspaceFolders: nothing, onDidGrantWorkspaceTrust: nothing,
		createFileSystemWatcher: () => ({ onDidChange: nothing, onDidCreate: nothing, onDidDelete: nothing, dispose() { /* nothing */ } }),
		onDidChangeTextDocument: changed.event, onDidDeleteFiles: nothing, onDidRenameFiles: nothing, registerTextDocumentContentProvider: nothing,
		fs: {
			async readFile(u: Uri) { return new Uint8Array(fs.readFileSync(file(u))); },
			async writeFile(u: Uri, b: Uint8Array) { fs.writeFileSync(file(u), b); },
			async stat(u: Uri) { return { type: fs.statSync(file(u)).isFile() ? 1 : 2, size: fs.statSync(file(u)).size }; },
			async createDirectory(u: Uri) { fs.mkdirSync(file(u), { recursive: true }); },
			async delete(u: Uri, o?: { recursive?: boolean }) { fs.rmSync(file(u), { recursive: !!o?.recursive }); },
			async readDirectory(u: Uri) { return fs.readdirSync(file(u)).map(n => [n, 1]); },
		},
	},
	window: {
		visibleTextEditors: [], activeTextEditor: undefined,
		createTextEditorDecorationType: nothing, onDidChangeVisibleTextEditors: nothing, onDidChangeActiveTextEditor: nothing, onDidChangeTextEditorSelection: nothing,
		async showWarningMessage() { return undefined; },
	},
	languages: { registerCodeLensProvider: nothing },
	commands: {
		registerCommand(id: string, fn: (...a: any[]) => unknown) { commands.set(id, fn); return nothing(); },
		async executeCommand(id: string, ...a: unknown[]) { return commands.get(id)?.(...a); },
		async getCommands() { return ['_openCursor.diff.set']; },
	},
};

const m = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const original = m._load;
m._load = function (request: string, ...rest: unknown[]) {
	return request === 'vscode' ? vscode : original.call(this, request, ...rest);
};

export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-edits-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

/** An extension context whose state lives on through a "reload". */
export function context(name: string): any {
	const state = new Map<string, unknown>();
	const memento = { get: (k: string) => state.get(k), async update(k: string, v: unknown) { if (v === undefined) { state.delete(k); } else { state.set(k, JSON.parse(JSON.stringify(v))); } } };
	return { subscriptions: [], storageUri: Uri.file(path.join(dir, 'storage', name)), workspaceState: memento, globalState: memento };
}
