/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  The exact bytes of a file before an edit, so Undo can bring a deleted file back as it was. No vscode import.
 *--------------------------------------------------------------------------------------------*/

import { isUtf8Name, stripBom, unsafeEncoding } from './encoding';
import { minimalRawEdit, norm } from './hunks';

export interface Snapshot {
	readonly bytes: Uint8Array;
	/** What the bytes say, with `\n` endings and no BOM. */
	readonly text: string;
	readonly utf8: boolean;
}

/** The document VS Code has open for a file. */
export interface OpenText {
	readonly text: string;
	readonly dirty: boolean;
	readonly encoding: string | undefined;
}

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const decode = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');

/** Undefined when nothing tells what the bytes say: not UTF-8, and no saved document to compare them with. */
export function snapshotOf(bytes: Uint8Array, open: OpenText | undefined): Snapshot | undefined {
	if (!unsafeEncoding(bytes) && isUtf8Name(open?.encoding)) {
		return { bytes, text: norm(stripBom(decode(bytes))), utf8: true };
	}
	return open && !open.dirty ? { bytes, text: norm(open.text), utf8: false } : undefined;
}

/** The bytes that put `text` back: the file's own if they say the same, else `text` with that file's line endings and BOM. */
export function bytesFor(text: string, was: Snapshot | undefined): Uint8Array {
	const wanted = norm(text);
	if (was?.text === wanted) {
		return was.bytes;
	}
	if (!was?.utf8) {
		return utf8(wanted);
	}
	const full = decode(was.bytes);
	const raw = stripBom(full);
	const edit = minimalRawEdit(raw, wanted, '\n');
	const next = edit ? raw.slice(0, edit.start) + edit.text + raw.slice(edit.end) : raw;
	return utf8(full.slice(0, full.length - raw.length) + next);
}

/**
 * The bytes behind text that was captured before a change. `disk` is the file as it is now, which a CLI agent may
 * already have changed; then the text itself is the best copy, with the BOM an editor document does not show.
 */
export function bytesBehind(text: string, disk: Uint8Array | undefined, open: OpenText | undefined): Uint8Array {
	const was = disk && snapshotOf(disk, open);
	if (was && was.text === norm(stripBom(text))) {
		return was.bytes;
	}
	const bom = !!disk && disk[0] === 0xef && disk[1] === 0xbb && disk[2] === 0xbf;
	return utf8((bom ? '\uFEFF' : '') + (bom ? stripBom(text) : text));
}

/** True when the bytes, read as UTF-8, say `text`. */
export function says(bytes: Uint8Array, text: string): boolean {
	return !unsafeEncoding(bytes) && norm(stripBom(decode(bytes))) === norm(stripBom(text));
}
