/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Antigravity CLI runner (`agy`), Google's successor to Gemini CLI for personal accounts. It
 *  shares the `gemini-cli` agent id, so chats and settings from before the switch keep working.
 *  Checked against agy 1.6.5: `--output-format stream-json` emits init / step_update / result,
 *  the prompt goes in over stdin as one stream-json message, and `--settings` carries permission
 *  rules for this run only. Headless runs cannot ask: a refused action ends the turn, reports
 *  SUCCESS with an empty answer and lists itself under `denied_actions`.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { antigravityModeArgs, cliPromptPrefix } from './modeArgs';
import { TurnTracker } from './tracking';
import type { RunOptions, RunResult, TurnHost } from './types';
import { arr, displayPath, friendlyError, num, oneLine, parseJson, rec, resolveInCwd, silentFailure, spawnCli, str, truncate, watchOutput } from './util';

const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'notebook_edit']);
const SHELL_TOOLS = new Set(['run_command']);

function pathArg(p: Record<string, unknown> | undefined): string | undefined {
	return str(p?.Path) ?? str(p?.TargetFile) ?? str(p?.AbsolutePath) ?? str(p?.DirectoryPath) ?? str(p?.SearchPath);
}

export function antigravityToolView(tool: string, params: Record<string, unknown> | undefined, phase: 'run' | 'done', cwd: string): { name: string; title: string; command?: { text: string; cwd?: string } } {
	const run = phase === 'run';
	const p = pathArg(params);
	const rel = p ? displayPath(cwd, resolveInCwd(cwd, p)) : undefined;
	const query = oneLine(str(params?.Query) ?? str(params?.Pattern) ?? '', 50);
	switch (tool) {
		case 'run_command': {
			const cmd = str(params?.CommandLine) ?? '';
			return { name: 'run_terminal_cmd', title: `${run ? 'Running' : 'Ran'} \`${oneLine(cmd, 70)}\``, command: { text: cmd, cwd } };
		}
		case 'read_file':
		case 'view_file':
			return { name: 'read_file', title: `${run ? 'Reading' : 'Read'} ${rel ?? 'file'}` };
		case 'write_file':
		case 'write_to_file':
			return { name: 'write_file', title: `${run ? 'Writing' : 'Wrote'} ${rel ?? 'file'}` };
		case 'edit_file':
		case 'replace_file_content':
		case 'multi_replace_file_content':
		case 'notebook_edit':
			return { name: 'edit_file', title: `${run ? 'Editing' : 'Edited'} ${rel ?? 'file'}` };
		case 'list_dir':
			return { name: 'list_dir', title: `${run ? 'Listing' : 'Listed'} ${rel ?? 'directory'}` };
		case 'find_by_name':
			return { name: 'glob_file_search', title: `${run ? 'Finding' : 'Found'} files${query ? ` \`${query}\`` : ''}` };
		case 'grep_search':
			return { name: 'grep', title: `${run ? 'Searching' : 'Searched'}${query ? ` \`${query}\`` : ' files'}` };
		case 'read_url_content':
			return { name: 'fetch_url', title: `${run ? 'Fetching' : 'Fetched'} ${oneLine(str(params?.Url) ?? 'page', 70)}` };
		case 'search_web':
			return { name: 'web_search', title: `${run ? 'Searching the web' : 'Searched the web'}${str(params?.query) ? ` for \`${oneLine(str(params?.query)!, 60)}\`` : ''}` };
		default:
			return { name: tool, title: `${run ? 'Running' : 'Ran'} ${tool.replace(/_/g, ' ')}` };
	}
}

export class AntigravityParser {
	sessionId?: string;
	sawResult = false;
	failure?: string;
	/** What a refused action wanted to do; the CLI ends the turn there without saying so in its answer. */
	denied: string[] = [];
	private streamed = false;
	private readonly startedAt = new Map<number, number>();

	constructor(
		private readonly cwd: string,
		private readonly host: TurnHost,
		private readonly tracker: Pick<TurnTracker, 'afterToolCall'>,
	) {}

	async feed(ev: Record<string, unknown>): Promise<void> {
		switch (ev.event) {
			case 'init':
				this.sessionId = str(ev.conversation_id) ?? this.sessionId;
				return;
			case 'step_update':
				return this.step(rec(ev.step_update));
			case 'result':
				return this.finish(rec(ev.result));
		}
	}

	private async step(s: Record<string, unknown> | undefined): Promise<void> {
		if (!s) {
			return;
		}
		this.sessionId = str(s.conversation_id) ?? this.sessionId;
		if (s.step_type === 'agent_response') {
			const text = str(s.text_delta);
			if (text) {
				this.streamed = true;
				this.host.text(text);
			}
			return;
		}
		if (s.step_type !== 'tool') {
			return;
		}
		const info = rec(s.tool_info);
		const tool = str(info?.name) ?? str(s.tool_name) ?? 'tool';
		const params = rec(info?.parameters);
		const index = num(s.step_index) ?? this.startedAt.size;
		const id = `agy-${this.sessionId ?? ''}-${index}`;
		const known = this.startedAt.has(index);
		if (!known) {
			this.startedAt.set(index, Date.now());
			const v = antigravityToolView(tool, params, 'run', this.cwd);
			this.host.toolStart({ type: 'tool', id, name: v.name, args: params, status: 'running', title: v.title, command: v.command });
		}
		if (s.state !== 'DONE' && s.state !== 'ERROR') {
			return;
		}
		const failed = s.state === 'ERROR';
		const error = str(rec(info?.error)?.message);
		const v = antigravityToolView(tool, params, 'done', this.cwd);
		if (failed && /denied permission|permission check failed/i.test(error ?? '')) {
			this.denied.push(v.command ? `run \`${oneLine(v.command.text, 80)}\`` : `${tool.replace(/_/g, ' ')}${pathArg(params) ? ` ${pathArg(params)}` : ''}`);
		}
		const out = failed ? error : str(info?.output)?.replace(/^Command exited with code 0\.\s*(?:Command output:\n)?/, '');
		this.host.toolUpdate({
			type: 'tool', id, name: v.name, args: params, status: failed ? 'error' : 'done', title: v.title,
			output: out && (failed || SHELL_TOOLS.has(tool) || tool === 'read_url_content') ? truncate(out.replace(/\r\n/g, '\n'), 3000) : undefined,
			command: v.command, durationMs: Date.now() - this.startedAt.get(index)!,
		});
		if (!failed && (EDIT_TOOLS.has(tool) || SHELL_TOOLS.has(tool))) {
			const p = pathArg(params);
			await this.tracker.afterToolCall(p && EDIT_TOOLS.has(tool) ? [resolveInCwd(this.cwd, p)] : undefined);
		}
	}

	private finish(r: Record<string, unknown> | undefined): void {
		this.sawResult = true;
		this.sessionId = str(r?.conversation_id) || this.sessionId;
		const u = rec(r?.usage);
		if (u) {
			this.host.usage({ inputTokens: (num(u.input_tokens) ?? 0) + (num(u.cache_read_tokens) ?? 0), outputTokens: num(u.output_tokens) ?? 0 });
		}
		if (r?.status !== 'SUCCESS') {
			this.failure = str(r?.error) || 'Antigravity reported an error.';
			return;
		}
		const answer = str(r.response)?.trim();
		if (answer && !this.streamed) {
			this.host.text(answer);
		}
		if (!answer && arr(r.denied_actions).length) {
			this.failure = `Antigravity stopped because it was not allowed to ${this.denied.at(-1) ?? 'use a tool'}, and it cannot ask from here. Choose Full access in the permission menu under the chat box, or add the command to the allowlist in Settings, then send "continue".`;
		}
	}
}

/** `agy models` prints `id<TAB>label` lines after a progress line. */
export function parseAntigravityModels(stdout: string): { id: string; label: string }[] {
	const out: { id: string; label: string }[] = [];
	for (const line of stdout.split('\n')) {
		const m = /^(\S+)\t+(.+?)\s*$/.exec(line);
		if (m) {
			out.push({ id: m[1], label: m[2] });
		}
	}
	return out;
}

export async function runAntigravity(o: RunOptions): Promise<RunResult> {
	let tmpDir: string | undefined;
	let prompt = cliPromptPrefix(o.mode) + o.prompt;
	if (o.images?.length) {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-agy-'));
		const files = o.images.map((img, i) => {
			const p = path.join(tmpDir!, `image-${i}.${img.mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'png'}`);
			fs.writeFileSync(p, Buffer.from(img.data, 'base64'));
			return p;
		});
		prompt += `\n\nThe user attached ${files.length === 1 ? 'an image' : 'images'}. Open with your file tool before answering:\n${files.join('\n')}`;
	}
	try {
		const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...antigravityModeArgs(o, tmpDir)];
		// `pro` and `flash` are Gemini CLI names a chat from before the switch may still carry
		if (o.model && !['default', 'pro', 'flash'].includes(o.model)) {
			args.push('--model', o.model);
		}
		if (o.sessionId) {
			args.push('--conversation', o.sessionId);
		}
		args.push(...o.extraArgs);
		const watch = watchOutput(o.host);
		const tracker = await TurnTracker.create(o.cwd, o.env, watch.host);
		const parser = new AntigravityParser(o.cwd, watch.host, tracker);
		let queue: Promise<void> = Promise.resolve();
		const proc = spawnCli(o.binary, args, {
			cwd: o.cwd, env: o.env, signal: o.signal,
			stdin: JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n',
			onLine: line => {
				o.rawLog?.(line);
				const ev = parseJson(line);
				if (ev) {
					queue = queue.then(() => parser.feed(ev)).catch(() => undefined);
				}
			},
		});
		const exit = await proc.exited;
		await queue;
		await tracker.afterToolCall().catch(() => undefined);
		const sid = parser.sessionId || o.sessionId;
		if (o.signal.aborted) {
			return { sessionId: sid, stopReason: 'aborted' };
		}
		if (exit.spawnError) {
			return { stopReason: 'error', error: `Could not start Antigravity: ${exit.spawnError}` };
		}
		// the result line says only "failed or timed out"; stderr has the reason
		const failure = parser.failure && /authentication/i.test(parser.failure) ? proc.stderr() || parser.failure : parser.failure;
		if (failure) {
			return { sessionId: sid, stopReason: 'error', error: friendlyError('gemini-cli', failure, 'Antigravity') };
		}
		if (!parser.sawResult && exit.code !== 0) {
			return { sessionId: sid, stopReason: 'error', error: friendlyError('gemini-cli', proc.stderr() || `agy exited with code ${exit.code}`, 'Antigravity') };
		}
		const quiet = silentFailure('gemini-cli', watch.produced(), parser.sawResult, proc.stderr(), 'Antigravity');
		return quiet ? { sessionId: sid, stopReason: 'error', error: quiet } : { sessionId: sid, stopReason: 'done' };
	} finally {
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	}
}
