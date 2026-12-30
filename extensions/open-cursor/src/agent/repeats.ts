/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Stops a model that sends the same tool call over and over. Pure.
 *--------------------------------------------------------------------------------------------*/

/** From this many identical calls in a row on, the call is answered without running. */
export const BLOCK_FROM = 4;
/** This many blocked calls in a row end the turn. */
export const STOP_AFTER = 10;

/** `sleep 30; gh run view 1` and the like: a command that waits first is asking again on purpose. */
const WAITS = /(^|[;&|(]\s*)(sleep|start-sleep|timeout(\.exe)?\s+(\/t\s+)?\d|ping\s+-n)\b/i;

/**
 * Calls whose answer can change while nothing else happens. The language servers catch up after an
 * edit, and what an MCP tool does with the same arguments (next page, press a key, job status) is not ours to know.
 */
export function mayRepeat(name: string, args: unknown): boolean {
	if (name === 'read_lints' || name.startsWith('mcp_')) { return true; }
	const command = name === 'run_terminal_cmd' ? (args as { command?: unknown } | undefined)?.command : undefined;
	return typeof command === 'string' && WAITS.test(command);
}

export class RepeatGuard {
	private last: string | undefined;
	private count = 0;
	private stuckOn: string | undefined;

	/** Name of the tool the model could not let go of, once the turn should end. */
	get stuck(): string | undefined { return this.stuckOn; }

	/** Counts a call and returns how many times in a row it has been made. */
	add(name: string, args: unknown): number {
		const sig = `${name}:${JSON.stringify(args)}`;
		this.count = sig === this.last ? this.count + 1 : 1;
		this.last = sig;
		if (this.count >= BLOCK_FROM - 1 + STOP_AFTER && !mayRepeat(name, args)) { this.stuckOn = name; }
		return this.count;
	}

	/** The earlier results left the context, so asking again is fair. */
	reset(): void { this.last = undefined; this.count = 0; }
}
