/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Pure restore planning for checkpoints, no vscode import.
 *--------------------------------------------------------------------------------------------*/

export interface CheckpointRecord {
	readonly id: string;
	/** uri string to blob hash of the content before the checkpoint; null if the file did not exist. */
	readonly files: Readonly<Record<string, string | null>>;
	/** uri string to blob hash of the exact bytes, only for files whose content blob is not those bytes already (not UTF-8). */
	readonly raw?: Readonly<Record<string, string>>;
}

/**
 * `records` are the chat's checkpoints in creation order. Restoring checkpoint T means every file
 * touched in T or any later checkpoint goes back to its EARLIEST captured before-content.
 * Returns undefined when T is unknown.
 */
export function planRestore(records: readonly CheckpointRecord[], targetId: string): Map<string, string | null> | undefined {
	const start = records.findIndex(r => r.id === targetId);
	if (start === -1) {
		return undefined;
	}
	const plan = new Map<string, string | null>();
	for (let i = start; i < records.length; i++) {
		for (const [uri, hash] of Object.entries(records[i].files)) {
			if (!plan.has(uri)) {
				plan.set(uri, hash);
			}
		}
	}
	return plan;
}

/** The hash of the exact bytes of `uri`, from the record planRestore took its content from. */
export function rawHashOf(records: readonly CheckpointRecord[], targetId: string, uri: string): string | undefined {
	const start = records.findIndex(r => r.id === targetId);
	return start === -1 ? undefined : records.slice(start).find(r => uri in r.files)?.raw?.[uri];
}
