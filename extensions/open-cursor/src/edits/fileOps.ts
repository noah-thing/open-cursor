/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  File helpers shared by pending edits and checkpoints.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { unsafeEncoding } from './encoding';
import { minimalRawEdit, norm } from './hunks';
import { snapshotOf, type OpenText, type Snapshot } from './snapshot';

export async function openDoc(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(uri);
	} catch {
		return undefined;
	}
}

/** Current text with `\n` endings, or undefined if the file does not exist. */
export async function readCurrent(uri: vscode.Uri): Promise<string | undefined> {
	const doc = await openDoc(uri);
	return doc ? norm(doc.getText()) : undefined;
}

export async function readBytes(uri: vscode.Uri): Promise<Uint8Array | undefined> {
	try {
		return await vscode.workspace.fs.readFile(uri);
	} catch {
		return undefined;
	}
}

export function openText(uri: vscode.Uri): OpenText | undefined {
	const key = uri.toString();
	const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === key);
	return doc && { text: doc.getText(), dirty: doc.isDirty, encoding: doc.encoding };
}

/** The file as it is on disk now. Undefined when there is none, or when its bytes cannot be matched to text. */
export async function takeSnapshot(uri: vscode.Uri): Promise<Snapshot | undefined> {
	const bytes = await readBytes(uri);
	if (!bytes) {
		return undefined;
	}
	await openDoc(uri);
	return snapshotOf(bytes, openText(uri));
}

// Files whose writes should stay in the editor buffer for now (inline edit streaming).
const holdSave = new Map<string, number>();

/** While held, writeDocument leaves the document dirty instead of saving. Call the result to release. */
export function holdSaves(uri: vscode.Uri): () => void {
	const k = uri.toString();
	holdSave.set(k, (holdSave.get(k) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) { return; }
		released = true;
		const n = (holdSave.get(k) ?? 1) - 1;
		if (n <= 0) { holdSave.delete(k); } else { holdSave.set(k, n); }
	};
}

/** Writes through the editor buffer so undo and dirty state stay right, then saves. Creates the file if missing. */
export async function writeDocument(uri: vscode.Uri, text: string, opts: { save?: boolean } = {}): Promise<void> {
	let doc = await openDoc(uri);
	if (!doc) {
		try {
			await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
		} catch { /* directory already exists */ }
		await vscode.workspace.fs.writeFile(uri, Buffer.from(norm(text), 'utf8'));
		return;
	}
	const old = doc.getText();
	const m = minimalRawEdit(old, text, doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
	if (m) {
		const we = new vscode.WorkspaceEdit();
		we.replace(uri, new vscode.Range(doc.positionAt(m.start), doc.positionAt(m.end)), m.text);
		await vscode.workspace.applyEdit(we);
		doc = (await openDoc(uri)) ?? doc;
	}
	if (doc.isDirty && opts.save !== false && !holdSave.has(uri.toString())) {
		const saved = await doc.save();
		if (!saved && doc.isDirty) {
			throw new Error(`Could not save ${vscode.workspace.asRelativePath(uri, false)}. It may be read-only or changed on disk; the change is only in the editor and the file on disk is unchanged.`);
		}
	}
}

/** Puts a file back as it was. A deleted one gets `bytes`; one that is still there is edited, which keeps its encoding. */
export async function restoreDocument(uri: vscode.Uri, text: string, bytes: Uint8Array): Promise<void> {
	const disk = await readBytes(uri);
	// other schemes (an untitled file, a notebook cell) have a document and never a file
	if (!disk && uri.scheme === 'file' && !openText(uri)?.dirty) {
		await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
		await vscode.workspace.fs.writeFile(uri, bytes);
		return;
	}
	if (disk && text.includes('\uFFFD') && unsafeEncoding(disk)) {
		throw new Error(`${vscode.workspace.asRelativePath(uri, false)} was left alone. Its original text could not be read, so restoring it would damage the file.`);
	}
	await writeDocument(uri, text);
}

export async function deleteOnDisk(uri: vscode.Uri): Promise<void> {
	const we = new vscode.WorkspaceEdit();
	we.deleteFile(uri, { ignoreIfNotExists: true });
	await vscode.workspace.applyEdit(we);
}
