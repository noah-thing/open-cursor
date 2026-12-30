/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  How often a server that stopped by itself is started again. No vscode import.
 *--------------------------------------------------------------------------------------------*/

const WAITS_MS = [1_000, 5_000, 30_000, 120_000];
/** A server that ran this long counts as healthy, so its next stop starts from the shortest wait again. */
const HEALTHY_MS = 10 * 60_000;

export class RestartPlan {
	private used = 0;

	/** The wait before the next start, or undefined once the server has had all its restarts. `ranMs` is how long it was up. */
	next(ranMs: number): number | undefined {
		if (ranMs >= HEALTHY_MS) { this.used = 0; }
		return this.used < WAITS_MS.length ? WAITS_MS[this.used++] : undefined;
	}
}
