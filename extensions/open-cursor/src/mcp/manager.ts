/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  MCP client manager: Cursor-compatible mcp.json files, stdio + streamable HTTP/SSE servers,
 *  lazy start, hot reload, namespaced tools.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { IMcpManager, McpServerState } from '../services';
import type { ToolSchema } from '../providers/types';
import { describeServer, interpolateConfig, isHttp, isProjectSource, mergeLayers, prefixedToolName, type ResolvedServer, type ServerConfig } from './config';
import { openConnection, type Connection } from './connection';
import { RestartPlan } from './restart';

const DISABLED_KEY = 'openCursor.mcp.enabledOverrides';
/** The user's answer per project server: a hash of the config file and the exact config -> allowed or not. */
const APPROVAL_KEY = 'openCursor.mcp.projectApprovals';
/** The first `npx -y` of a server downloads it before it answers. */
const START_TIMEOUT_MS = 120_000;
const HTTP_TIMEOUT_MS = 60_000;
/** How long a tool call waits for servers that are still starting. */
const WAIT_FOR_START_MS = 30_000;
const CALL_TIMEOUT_MS = 10 * 60_000;

interface McpTool {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

interface Running {
	name: string;
	resolved: ResolvedServer;
	sig: string;
	status: McpServerState['status'];
	error?: string;
	transport: McpServerState['transport'];
	client?: Client;
	/** Set from the moment a connection is opened, so a stop also ends a server that is still starting. */
	connection?: Connection;
	tools: McpTool[];
	/** Resolves when the first connect attempt finished (ready, error or disabled). */
	started?: Promise<void>;
	generation: number;
	readonly restarts: RestartPlan;
	restartTimer?: ReturnType<typeof setTimeout>;
	/** True while the running start attempt is an automatic restart. */
	restarting?: boolean;
}

function configFiles(): { source: string; file: string }[] {
	const home = os.homedir();
	const files = [
		path.join(home, '.cursor', 'mcp.json'),
		path.join(home, '.open-cursor', 'mcp.json'),
	];
	for (const f of vscode.workspace.workspaceFolders ?? []) {
		files.push(path.join(f.uri.fsPath, '.cursor', 'mcp.json'), path.join(f.uri.fsPath, '.open-cursor', 'mcp.json'));
	}
	return files.map(file => ({ source: file, file }));
}

let loginPath: Promise<string | undefined> | undefined;
/** macOS GUI apps lack the user's shell PATH; ask a login shell once. */
function resolveLoginPath(): Promise<string | undefined> {
	loginPath ??= new Promise(resolve => {
		if (process.platform === 'win32') { return resolve(undefined); }
		const shell = process.env.SHELL || ['/bin/zsh', '/bin/bash', '/bin/sh'].find(f => fs.existsSync(f)) || '/bin/sh';
		try {
			execFile(shell, ['-ilc', 'echo __OC_PATH__${PATH}__OC_PATH__'], { timeout: 3000, env: process.env }, (err, stdout) => {
				const m = /__OC_PATH__(.*?)__OC_PATH__/s.exec(String(stdout ?? ''));
				resolve(!err || m ? m?.[1]?.trim() || undefined : undefined);
			});
		} catch {
			resolve(undefined);
		}
	});
	return loginPath;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
		p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
	});
}

function headerFetch(headers: Record<string, string> | undefined): typeof fetch | undefined {
	if (!headers || !Object.keys(headers).length) { return undefined; }
	return (input, init) => {
		const h = new Headers(init?.headers);
		for (const [k, v] of Object.entries(headers)) { h.set(k, v); }
		return fetch(input, { ...init, headers: h });
	};
}

export function createMcpManager(ctx: vscode.ExtensionContext): IMcpManager {
	const onDidChange = new vscode.EventEmitter<void>();
	const servers = new Map<string, Running>();
	let toolIndex = new Map<string, { server: Running; tool: McpTool }>();
	let started = false; // true once anything asked for tools; reloads then keep servers running
	let generation = 0;
	let disposed = false;

	const overrides = (): Record<string, boolean> => ctx.globalState.get<Record<string, boolean>>(DISABLED_KEY) ?? {};

	// A cloned repository can ship an mcp.json. Its servers run programs on this machine, so they only
	// start in a trusted folder and after the user has seen the exact command and allowed it.
	const folders = () => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
	const approvalId = (r: ResolvedServer) => createHash('sha256').update(r.source + '\0' + r.name + '\0' + JSON.stringify(r.config)).digest('hex');
	const approvals = (): Record<string, boolean> => ctx.globalState.get<Record<string, boolean>>(APPROVAL_KEY) ?? {};
	const asking = new Map<string, Promise<boolean | undefined>>();

	function askApproval(r: ResolvedServer): Promise<boolean | undefined> {
		const id = approvalId(r);
		const known = approvals()[id];
		if (known !== undefined) { return Promise.resolve(known); }
		let p = asking.get(id);
		if (!p) {
			const where = vscode.workspace.asRelativePath(r.source, true);
			p = (async () => {
				const pick = await vscode.window.showWarningMessage(
					`This project wants to start the MCP server "${r.name}"`,
					{ modal: true, detail: `${describeServer(r.config)}\n\nFrom ${where}. Only allow it if you trust this project: the server runs with your user's permissions.` },
					'Allow', 'Don\'t Allow');
				if (pick === undefined) { return undefined; } // closed: ask again next time
				await ctx.globalState.update(APPROVAL_KEY, { ...approvals(), [id]: pick === 'Allow' });
				return pick === 'Allow';
			})().finally(() => asking.delete(id));
			asking.set(id, p);
		}
		return p;
	}

	/** Undefined when the server may start; otherwise why it may not. */
	async function projectBlock(r: ResolvedServer): Promise<string | undefined> {
		if (!isProjectSource(r.source, folders())) { return undefined; }
		if (!vscode.workspace.isTrusted) { return 'Not started: this folder is not trusted. Trust it to use its MCP servers.'; }
		const ok = await askApproval(r);
		if (ok === true) { return undefined; }
		return ok === false ? 'Not started: you chose not to allow this project server.' : 'Not started yet: waiting for your approval.';
	}
	const isEnabled = (r: ResolvedServer) => overrides()[r.name] ?? !(r.config.disabled === true);

	function fire(): void {
		rebuildToolIndex();
		onDidChange.fire();
	}

	function rebuildToolIndex(): void {
		const idx = new Map<string, { server: Running; tool: McpTool }>();
		for (const s of servers.values()) {
			if (s.status !== 'ready') { continue; }
			for (const tool of s.tools) {
				let name = prefixedToolName(s.name, tool.name);
				while (idx.has(name)) { name = prefixedToolName(s.name, tool.name + '_' + idx.size); }
				idx.set(name, { server: s, tool });
			}
		}
		toolIndex = idx;
	}

	function readResolved(): ResolvedServer[] {
		const layers = configFiles().map(({ source, file }) => {
			let text = '';
			try { text = fs.readFileSync(file, 'utf8'); } catch { /* missing */ }
			return { source, text };
		});
		const wf = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const vars = { workspaceFolder: wf, home: os.homedir(), env: process.env };
		return mergeLayers(layers).map(r => ({ ...r, config: interpolateConfig(r.config, vars) }));
	}

	/** Opens a connection for `s`, unless the server was stopped since the start that asked for it. */
	async function open(s: Running, gen: number, transport: () => Transport, timeoutMs: number): Promise<Client> {
		if (gen !== s.generation || disposed) { throw new Error('stopped'); }
		const c = openConnection(transport(), timeoutMs);
		s.connection = c;
		await c.ready;
		return c.client;
	}

	async function connect(s: Running, gen: number, cfg: ServerConfig): Promise<{ client: Client; transport: McpServerState['transport'] }> {
		if (!isHttp(cfg)) {
			const lp = await resolveLoginPath();
			const env: Record<string, string> = {};
			for (const [k, v] of Object.entries(process.env)) { if (typeof v === 'string') { env[k] = v; } }
			if (lp) { env.PATH = lp; }
			Object.assign(env, cfg.env);
			const client = await open(s, gen, () => {
				const transport = new StdioClientTransport({
					command: cfg.command,
					args: cfg.args ?? [],
					env,
					cwd: cfg.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
					stderr: 'pipe',
				});
				transport.stderr?.on('data', () => undefined); // drain so the child never blocks
				return transport as Transport;
			}, START_TIMEOUT_MS);
			return { client, transport: 'stdio' };
		}
		const url = new URL(cfg.url);
		const f = headerFetch(cfg.headers);
		try {
			return { client: await open(s, gen, () => new StreamableHTTPClientTransport(url, { fetch: f }) as Transport, HTTP_TIMEOUT_MS), transport: 'http' };
		} catch (first) {
			try {
				return { client: await open(s, gen, () => new SSEClientTransport(url, { fetch: f }) as Transport, HTTP_TIMEOUT_MS), transport: 'sse' };
			} catch {
				throw first;
			}
		}
	}

	async function refreshTools(s: Running): Promise<void> {
		if (!s.client) { return; }
		const tools: McpTool[] = [];
		let cursor: string | undefined;
		do {
			const res = await s.client.listTools(cursor ? { cursor } : undefined);
			for (const t of res.tools) {
				tools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> });
			}
			cursor = res.nextCursor;
		} while (cursor);
		s.tools = tools;
	}

	function startServer(s: Running): Promise<void> {
		if (s.started) { return s.started; }
		clearTimeout(s.restartTimer);
		s.status = 'starting';
		const gen = s.generation;
		s.started = (async () => {
			try {
				const blocked = await projectBlock(s.resolved);
				if (blocked) {
					if (gen !== s.generation) { return; }
					s.status = 'disabled';
					s.error = blocked;
					s.started = undefined;
					fire();
					return;
				}
				const { client, transport } = await connect(s, gen, s.resolved.config);
				if (gen !== s.generation || disposed) { return; } // stopServer ended the connection
				s.client = client;
				s.transport = transport;
				let readyAt = 0;
				client.onclose = () => {
					if (s.client === client && s.status === 'ready') {
						s.status = 'error';
						s.error = 'Server connection closed';
						s.client = undefined;
						s.connection = undefined;
						s.tools = [];
						restartLater(s, Date.now() - readyAt);
						fire();
					}
				};
				client.onerror = () => undefined;
				client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
					try { await refreshTools(s); fire(); } catch { /* keep old list */ }
				});
				await refreshTools(s);
				readyAt = Date.now();
				s.status = 'ready';
				s.error = undefined;
				s.restarting = false;
			} catch (e) {
				if (gen !== s.generation) { return; }
				s.status = 'error';
				s.error = e instanceof Error ? e.message : String(e);
				s.client = undefined;
				s.tools = [];
				void s.connection?.close(); // it may have connected and then failed to list its tools
				s.connection = undefined;
				if (s.restarting) { restartLater(s, 0); }
			}
			fire();
		})();
		fire();
		return s.started;
	}

	/** Starts a server again that stopped by itself. The wait grows, and a server that keeps stopping is left off. */
	function restartLater(s: Running, ranMs: number): void {
		s.started = undefined;
		const wait = s.restarts.next(ranMs);
		if (wait === undefined) {
			s.restarting = false;
			s.error = `The server keeps stopping, so it was left off. Reload the MCP servers to try again. Last error: ${s.error}`;
			return;
		}
		s.restarting = true;
		s.restartTimer = setTimeout(() => void startServer(s), wait);
	}

	async function stopServer(s: Running, now = false): Promise<void> {
		s.generation++;
		clearTimeout(s.restartTimer);
		s.restarting = false;
		const c = s.connection;
		s.connection = undefined;
		s.client = undefined;
		s.tools = [];
		s.started = undefined;
		await c?.close(now);
	}

	/** Diff the config against running servers: keep unchanged ones, restart changed, drop removed. */
	async function sync(): Promise<void> {
		const resolved = readResolved();
		const seen = new Set<string>();
		for (const r of resolved) {
			seen.add(r.name);
			const sig = JSON.stringify(r.config) + '|' + r.source;
			const enabled = isEnabled(r);
			let s = servers.get(r.name);
			if (s && s.sig !== sig) {
				await stopServer(s);
				servers.delete(r.name);
				s = undefined;
			}
			if (!s) {
				s = { name: r.name, resolved: r, sig, status: enabled ? 'starting' : 'disabled', transport: isHttp(r.config) ? 'http' : 'stdio', tools: [], generation: generation++, restarts: new RestartPlan() };
				if (!enabled) { s.status = 'disabled'; }
				servers.set(r.name, s);
			} else if (!enabled && s.status !== 'disabled') {
				await stopServer(s);
				s.status = 'disabled';
				s.error = undefined;
			} else if (enabled && s.status === 'disabled') {
				s.status = 'starting';
			}
			if (started && enabled && !s.started) { void startServer(s); }
		}
		for (const [name, s] of [...servers]) {
			if (!seen.has(name)) {
				await stopServer(s);
				servers.delete(name);
			}
		}
		fire();
	}

	let syncing: Promise<void> | undefined;
	const syncOnce = (): Promise<void> => {
		syncing = (syncing ?? Promise.resolve()).then(sync).catch(e => console.error('[open-cursor] mcp sync failed', e));
		return syncing;
	};

	function ensureStarted(): void {
		if (started) { return; }
		started = true;
		for (const s of servers.values()) {
			if (s.status !== 'disabled') { void startServer(s); }
		}
	}

	/** Shortly after launch, start the user's own servers so the first message has their tools. Project servers wait until the agent needs tools, then ask. */
	function warmUserServers(): void {
		for (const s of servers.values()) {
			if (s.status !== 'disabled' && !isProjectSource(s.resolved.source, folders())) { void startServer(s); }
		}
	}

	function getServers(): McpServerState[] {
		return [...servers.values()].map(s => ({
			name: s.name,
			status: s.status,
			error: s.error,
			toolCount: s.tools.length,
			source: s.resolved.source,
			transport: s.transport,
		}));
	}

	function getTools(): ToolSchema[] {
		ensureStarted();
		return [...toolIndex].map(([name, { server, tool }]) => ({
			name,
			description: `[MCP ${server.name}] ${tool.description ?? tool.name}`,
			parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
		}));
	}

	async function callTool(prefixedName: string, args: unknown, signal: AbortSignal) {
		await syncing;
		ensureStarted();
		let entry = toolIndex.get(prefixedName);
		if (!entry) {
			// Servers may still be connecting on the first call.
			await withTimeout(Promise.all([...servers.values()].map(s => s.started)), WAIT_FOR_START_MS, 'start').catch(() => undefined);
			entry = toolIndex.get(prefixedName);
		}
		if (!entry || !entry.server.client) {
			return { content: `MCP tool not available: ${prefixedName}`, isError: true };
		}
		try {
			const res = await entry.server.client.callTool(
				{ name: entry.tool.name, arguments: (args && typeof args === 'object' ? args : {}) as Record<string, unknown> },
				undefined,
				{ signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true },
			);
			const texts: string[] = [];
			const images: { mediaType: string; data: string }[] = [];
			const parts = Array.isArray((res as { content?: unknown }).content) ? (res as { content: Record<string, any>[] }).content : [];
			for (const p of parts) {
				if (p.type === 'text') { texts.push(String(p.text)); }
				else if (p.type === 'image') { images.push({ mediaType: String(p.mimeType), data: String(p.data) }); }
				else if (p.type === 'resource' && p.resource) {
					if (typeof p.resource.text === 'string') { texts.push(p.resource.text); }
					else if (typeof p.resource.blob === 'string' && String(p.resource.mimeType ?? '').startsWith('image/')) {
						images.push({ mediaType: String(p.resource.mimeType), data: p.resource.blob });
					} else { texts.push(`[resource ${p.resource.uri ?? ''}]`); }
				} else if (p.type === 'resource_link') { texts.push(`[resource ${p.uri ?? ''}]`); }
			}
			const structured = (res as { structuredContent?: unknown }).structuredContent;
			if (!texts.length && !images.length && structured !== undefined) { texts.push(JSON.stringify(structured)); }
			return { content: texts.join('\n'), isError: (res as { isError?: boolean }).isError === true, ...(images.length ? { images } : {}) };
		} catch (e) {
			return { content: e instanceof Error ? e.message : String(e), isError: true };
		}
	}

	async function setEnabled(name: string, enabled: boolean): Promise<void> {
		const s = servers.get(name);
		if (enabled && s && isProjectSource(s.resolved.source, folders())) {
			const rest = { ...approvals() };
			delete rest[approvalId(s.resolved)];
			await ctx.globalState.update(APPROVAL_KEY, rest);
		}
		await ctx.globalState.update(DISABLED_KEY, { ...overrides(), [name]: enabled });
		await syncOnce();
	}

	async function reload(): Promise<void> {
		await Promise.all([...servers.values()].map(s => stopServer(s)));
		servers.clear();
		await syncOnce();
	}

	async function openConfig(scope: 'user' | 'workspace'): Promise<void> {
		let file: string;
		if (scope === 'user') {
			file = path.join(os.homedir(), '.open-cursor', 'mcp.json');
		} else {
			const wf = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			if (!wf) {
				void vscode.window.showWarningMessage('Open a folder to create a workspace MCP config.');
				return;
			}
			const own = path.join(wf, '.open-cursor', 'mcp.json');
			const cursorFile = path.join(wf, '.cursor', 'mcp.json');
			file = !fs.existsSync(own) && fs.existsSync(cursorFile) ? cursorFile : own;
		}
		if (!fs.existsSync(file)) {
			await fs.promises.mkdir(path.dirname(file), { recursive: true });
			await fs.promises.writeFile(file, JSON.stringify({ mcpServers: {} }, null, 2) + '\n', 'utf8');
		}
		await vscode.window.showTextDocument(vscode.Uri.file(file));
	}

	let reloadTimer: ReturnType<typeof setTimeout> | undefined;
	const scheduleSync = () => {
		clearTimeout(reloadTimer);
		reloadTimer = setTimeout(() => void syncOnce(), 500);
	};
	const watchers = configFiles().map(({ file }) => {
		const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
		w.onDidChange(scheduleSync);
		w.onDidCreate(scheduleSync);
		w.onDidDelete(scheduleSync);
		return w;
	});

	const warmup = setTimeout(() => warmUserServers(), 3000);
	void syncOnce();

	ctx.subscriptions.push(
		onDidChange,
		...watchers,
		vscode.workspace.onDidChangeWorkspaceFolders(scheduleSync),
		vscode.workspace.onDidGrantWorkspaceTrust(() => void reload()),
		vscode.commands.registerCommand('openCursor.mcp.reload', () => reload()),
		vscode.commands.registerCommand('openCursor.mcp.openUserConfig', () => openConfig('user')),
		vscode.commands.registerCommand('openCursor.mcp.openWorkspaceConfig', () => openConfig('workspace')),
		{
			dispose() {
				disposed = true;
				clearTimeout(warmup);
				clearTimeout(reloadTimer);
				for (const s of servers.values()) { void stopServer(s, true); }
			},
		},
	);

	return { onDidChange: onDidChange.event, getServers, getTools, callTool, setEnabled, reload, openConfig };
}
