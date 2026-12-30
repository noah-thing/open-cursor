/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Opens and ends one MCP connection, together with the process behind it. No vscode import.
 *--------------------------------------------------------------------------------------------*/

import type { ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { killTree } from '../cliAgents/util';

/** How long a server on Windows gets to leave by itself. The SDK ends its direct child after two seconds. */
const LEAVE_MS = 1000;

export interface Connection {
	readonly client: Client;
	/** Rejects when the server does not answer in time; the connection is ended then. */
	readonly ready: Promise<void>;
	/** With `now` nothing waits: timers no longer fire while the window is closing. */
	close(now?: boolean): Promise<void>;
}

export function openConnection(transport: Transport, timeoutMs: number, platform: string = process.platform): Connection {
	const client = new Client({ name: 'open-cursor', version: '0.1.0' }, { capabilities: {} });
	// the SDK gives up after 60 seconds unless told otherwise
	const connecting = client.connect(transport, { timeout: timeoutMs + 1000 });
	// The SDK hides the process and forgets it as soon as it starts closing. On Windows an npx server is a
	// cmd.exe with node below it, and once cmd.exe is gone nothing leads to the node process any more.
	const child = platform === 'win32' ? (transport as { _process?: ChildProcess })._process : undefined;
	const endTree = () => { if (child && child.exitCode === null && child.signalCode === null) { killTree(child, 'SIGKILL'); } };

	const close = async (now = false): Promise<void> => {
		if (now) { endTree(); }
		const timer = child && setTimeout(endTree, LEAVE_MS);
		await client.close().catch(() => undefined);
		clearTimeout(timer);
	};

	const ready = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			void close();
			reject(new Error(`connect timed out after ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);
		connecting.then(() => { clearTimeout(timer); resolve(); }, e => { clearTimeout(timer); void close(); reject(e); });
	});
	return { client, ready, close };
}
