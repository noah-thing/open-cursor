/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Bounded command output with a throttled live tail. No vscode import.
 *--------------------------------------------------------------------------------------------*/

import { stripAnsi } from '../../context/html';
import { tailLines } from '../tokens';

const MAX_CHARS = 400_000;
const KEEP_CHARS = 200_000;
/** Escape codes included, enough for the 6000 characters shown. */
const TAIL_CHARS = 24_000;
const UPDATE_MS = 100;

/** Drops the start of `s` up to a line break, so it does not begin inside an escape sequence. */
function lastPart(s: string, max: number): string {
	if (s.length <= max) { return s; }
	const part = s.slice(-max);
	const nl = part.indexOf('\n');
	return nl >= 0 && nl < max / 2 ? part.slice(nl + 1) : part;
}

export class OutputBuffer {
	private raw = '';
	private timer: ReturnType<typeof setTimeout> | undefined;
	private shownAt = 0;
	private closed = false;

	constructor(private readonly onTail?: (tail: string) => void) { }

	add(chunk: string): void {
		if (this.closed) { return; }
		this.raw += chunk;
		if (this.raw.length > MAX_CHARS) { this.raw = lastPart(this.raw, KEEP_CHARS); }
		if (!this.onTail || this.timer) { return; }
		const wait = this.shownAt + UPDATE_MS - Date.now();
		if (wait <= 0) { this.show(); } else { this.timer = setTimeout(() => this.show(), wait); }
	}

	/** Ends the live updates and returns the output. Later chunks are ignored. */
	close(): string {
		this.closed = true;
		clearTimeout(this.timer);
		return stripAnsi(this.raw);
	}

	private show(): void {
		this.timer = undefined;
		this.shownAt = Date.now();
		this.onTail?.(tailLines(stripAnsi(lastPart(this.raw, TAIL_CHARS)), 60, 6000));
	}
}
