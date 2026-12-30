/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Finds the agent CLIs. macOS GUI apps do not inherit the shell PATH, so we ask the user's login
 *  shell once (4s timeout) and also try the usual install locations. No vscode import.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CliAgentInfo } from '../services';
import type { CliAgentId } from './types';
import { isAntigravity } from '../shared/cliHints';
import { parseAntigravityModels } from './antigravity';
import { fallbackOpenCodeModels, listOpenCodeModels } from './opencodeSetup';
import { COMMON_BIN_DIRS, defaultShell, executableNames, exists, parseJson, rec, runQuick, withPath } from './util';

/** In order of preference. Antigravity took over from Gemini CLI, which only still works with an API key. */
export const BINARY_NAMES: Record<CliAgentId, readonly string[]> = { 'claude-code': ['claude'], codex: ['codex'], grok: ['grok'], 'gemini-cli': ['agy', 'gemini'], opencode: ['opencode'] };
export const AGENT_LABEL: Record<CliAgentId, string> = { 'claude-code': 'Claude Code', codex: 'Codex', grok: 'Grok', 'gemini-cli': 'Antigravity', opencode: 'OpenCode' };
export const AGENT_IDS: CliAgentId[] = ['claude-code', 'codex', 'grok', 'gemini-cli', 'opencode'];

export interface DetectConfig {
	readonly enabled: boolean;
	readonly paths: Partial<Record<CliAgentId, string>>;
}

interface ShellInfo {
	readonly path: string[];
	/** Full path by binary name. */
	readonly found: Readonly<Record<string, string>>;
}

let shellInfoPromise: Promise<ShellInfo> | undefined;

/** Runs the login shell once per process. A failed or timed out run is not remembered: the next call tries again. */
export function loginShellInfo(): Promise<ShellInfo> {
	if (!shellInfoPromise) {
		let failed = false;
		const p = (async (): Promise<ShellInfo> => {
			const info: { path: string[]; found: Record<string, string> } = { path: [], found: {} };
			const names = AGENT_IDS.flatMap(id => BINARY_NAMES[id]);
			if (process.platform === 'win32') {
				return info;
			}
			const shell = defaultShell();
			const script = `printf '__OC_PATH__%s\\n' "$PATH"; command -v ${names.join(' ')}`;
			// on a timeout keep whatever arrived, but do not remember it
			const r = await runQuick(shell, ['-ilc', script], { timeoutMs: 4000, keepPartial: true, env: { ...process.env, TERM: process.env.TERM ?? 'dumb' } });
			if (!r || r.timedOut) {
				failed = true;
			}
			if (!r) {
				return info;
			}
			for (const raw of r.stdout.split('\n')) {
				const line = raw.replace(/\r$/, '');
				const i = line.indexOf('__OC_PATH__');
				if (i >= 0) {
					info.path = line.slice(i + '__OC_PATH__'.length).split(path.delimiter).filter(Boolean);
				} else if (line.startsWith('/')) {
					const base = path.basename(line);
					if (names.includes(base) && !info.found[base]) {
						info.found[base] = line.trim();
					}
				}
			}
			return info;
		})();
		shellInfoPromise = p;
		void p.then(() => {
			if (failed && shellInfoPromise === p) {
				shellInfoPromise = undefined;
			}
		});
	}
	return shellInfoPromise;
}

export function resetLoginShellCache(): void {
	shellInfoPromise = undefined;
}

/** Windows allows quotes around a PATH entry with spaces or semicolons; path.join would keep them. */
const unquote = (d: string): string => d.replace(/^"(.*)"$/, '$1');

export async function resolveBinary(id: CliAgentId, cfg: DetectConfig): Promise<string | undefined> {
	const override = cfg.paths[id]?.trim();
	if (override) {
		const p = override.startsWith('~') ? path.join(os.homedir(), override.slice(1)) : override;
		// `where claude` lists the extensionless sh script npm leaves beside claude.cmd first; it cannot be spawned, so it goes last
		const bare = process.platform === 'win32' && !path.extname(p);
		for (const cand of bare ? [...executableNames(p).filter(c => c !== p), p] : [p]) {
			if (exists(cand)) {
				return cand;
			}
		}
	}
	const sh = await loginShellInfo();
	const dirs = [...COMMON_BIN_DIRS(), ...sh.path, ...(process.env.PATH ?? '').split(path.delimiter).map(unquote)];
	for (const binary of BINARY_NAMES[id]) {
		const fromShell = sh.found[binary];
		if (fromShell && exists(fromShell)) {
			return fromShell;
		}
		for (const d of dirs) {
			if (!d) {
				continue;
			}
			for (const name of executableNames(binary)) {
				const p = path.join(d, name);
				if (exists(p)) {
					return p;
				}
			}
		}
	}
	return undefined;
}

/** Environment for spawning a CLI: login-shell PATH first, then the usual dirs, then ours. */
export async function cliEnv(binary: string | undefined): Promise<NodeJS.ProcessEnv> {
	const sh = await loginShellInfo();
	const dirs = [binary ? path.dirname(binary) : '', ...sh.path, ...COMMON_BIN_DIRS(), ...(process.env.PATH ?? '').split(path.delimiter).map(unquote)];
	const seen = new Set<string>();
	const merged = dirs.filter(d => d && !seen.has(d) && !!seen.add(d));
	const env = withPath(process.env, merged.join(path.delimiter));
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}

export function parseVersion(text: string): string | undefined {
	const m = /\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(text);
	return m?.[0];
}

/** Claude Code sign in that lives in its settings: a key helper script, or env entries for a token, Bedrock or Vertex. */
export function claudeSettingsAuth(settings: Record<string, unknown> | undefined): boolean {
	if (!settings) {
		return false;
	}
	if (typeof settings.apiKeyHelper === 'string' && settings.apiKeyHelper.trim()) {
		return true;
	}
	const e = rec(settings.env);
	return !!e && ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(k => !!e[k] && e[k] !== '0' && e[k] !== 'false');
}

function claudeSettingsHaveAuth(home: string): boolean {
	const dir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
	return ['settings.json', 'settings.local.json'].some(f => {
		try {
			return claudeSettingsAuth(parseJson(fs.readFileSync(path.join(dir, f), 'utf8')));
		} catch {
			return false;
		}
	});
}

/** Returns undefined, never false, when the answer is not certain: a false locks the model picker. */
async function checkLogin(id: CliAgentId, binary: string, env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
	const home = os.homedir();
	switch (id) {
		case 'claude-code': {
			const on = (k: string): boolean => !!env[k] && env[k] !== '0' && env[k] !== 'false';
			if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN || on('CLAUDE_CODE_USE_BEDROCK') || on('CLAUDE_CODE_USE_VERTEX') || claudeSettingsHaveAuth(home)) {
				return true;
			}
			const r = await runQuick(binary, ['auth', 'status'], { env, timeoutMs: 6000 });
			const j = r ? parseJson(r.stdout) : undefined;
			if (j && typeof j.loggedIn === 'boolean') {
				return j.loggedIn;
			}
			return fs.existsSync(path.join(home, '.claude', '.credentials.json')) ? true : undefined;
		}
		case 'codex': {
			if (env.OPENAI_API_KEY || env.CODEX_API_KEY) {
				return true;
			}
			const r = await runQuick(binary, ['login', 'status'], { env, timeoutMs: 6000 });
			if (r && r.code === 0) {
				return true;
			}
			// only a clear "not logged in" counts; an older Codex without `login status`, or a custom provider, says something else
			if (r && /not logged in/i.test(r.stdout + '\n' + r.stderr) && !fs.existsSync(path.join(env.CODEX_HOME ?? path.join(home, '.codex'), 'auth.json'))) {
				return false;
			}
			return fs.existsSync(path.join(env.CODEX_HOME ?? path.join(home, '.codex'), 'auth.json')) ? true : undefined;
		}
		case 'grok':
			return (await grokStatus(binary, env)).loggedIn;
		case 'gemini-cli':
			if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENAI_USE_VERTEXAI) {
				return true;
			}
			return fs.existsSync(path.join(home, '.gemini', 'oauth_creds.json')) ? true : undefined;
		case 'opencode':
			// The free Zen models need no account.
			return true;
	}
}

/** Codex models the user can pick, read from the CLI's local model cache (no network). */
export function readCodexModels(): { id: string; label: string }[] {
	const out: { id: string; label: string }[] = [];
	try {
		const home = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
		const j = parseJson(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
		for (const m of (Array.isArray(j?.models) ? j.models : []) as unknown[]) {
			const r = rec(m);
			if (r && typeof r.slug === 'string' && r.visibility === 'list') {
				out.push({ id: r.slug, label: typeof r.display_name === 'string' ? r.display_name : r.slug });
			}
		}
	} catch {
		/* no cache yet */
	}
	return out;
}

/** Turns `grok models` output into model choices: lines like `  * grok-4.7 (default)` and `  - grok-4.6`. */
export function parseGrokModels(stdout: string): { id: string; label: string }[] {
	const out: { id: string; label: string }[] = [];
	for (const line of stdout.split('\n')) {
		const m = /^\s*[*-]\s+(\S+)/.exec(line);
		if (m) {
			out.push({ id: m[1], label: m[1].replace(/^grok-/, '').replace(/-/g, ' ') });
		}
	}
	return out;
}

/** Grok models from the CLI's local cache, used when `grok models` cannot run. */
export function readGrokModels(): { id: string; label: string }[] {
	const out: { id: string; label: string }[] = [];
	try {
		const j = parseJson(fs.readFileSync(path.join(os.homedir(), '.grok', 'models_cache.json'), 'utf8'));
		for (const [id, v] of Object.entries(rec(j?.models) ?? {})) {
			if (rec(rec(v)?.info)?.hidden !== true) {
				out.push({ id, label: id.replace(/^grok-/, '').replace(/-/g, ' ') });
			}
		}
	} catch {
		/* no cache yet */
	}
	return out;
}

/** `grok models` prints the login state and the models this account can use (about 0.5s, no model turn). */
async function grokStatus(binary: string, env: NodeJS.ProcessEnv): Promise<{ loggedIn: boolean | undefined; models: { id: string; label: string }[] }> {
	const r = await runQuick(binary, ['models'], { env, timeoutMs: 8000 });
	const text = r ? r.stdout + '\n' + r.stderr : '';
	const models = parseGrokModels(r?.stdout ?? '');
	if (/logged in/i.test(text) && !/not logged in/i.test(text)) {
		return { loggedIn: true, models };
	}
	if (/not logged in|not signed in|log ?in|sign in/i.test(text)) {
		return { loggedIn: false, models };
	}
	if (env.XAI_API_KEY || env.GROK_API_KEY) {
		return { loggedIn: true, models };
	}
	return { loggedIn: fs.existsSync(path.join(os.homedir(), '.grok', 'auth.json')) ? true : undefined, models };
}

export function modelsFor(id: CliAgentId): { id: string; label: string }[] {
	switch (id) {
		case 'claude-code':
			return [
				{ id: 'default', label: 'Default' },
				{ id: 'opus', label: 'Opus' },
				{ id: 'sonnet', label: 'Sonnet' },
				{ id: 'haiku', label: 'Haiku' },
			];
		case 'codex':
			return [{ id: 'default', label: 'Default' }, ...readCodexModels()];
		case 'grok': {
			const found = readGrokModels();
			return [{ id: 'default', label: 'Default' }, ...(found.length ? found : [{ id: 'grok-4.7', label: '4.7' }])];
		}
		case 'gemini-cli':
			return [{ id: 'default', label: 'Default' }];
		case 'opencode':
			return fallbackOpenCodeModels();
	}
}

export async function detectAgent(id: CliAgentId, cfg: DetectConfig): Promise<CliAgentInfo> {
	const base = { id, label: AGENT_LABEL[id], models: modelsFor(id) };
	if (!cfg.enabled) {
		return base;
	}
	const binary = await resolveBinary(id, cfg);
	if (!binary) {
		return base;
	}
	const env = await cliEnv(binary);
	if (id === 'grok') {
		const [st, gver] = await Promise.all([grokStatus(binary, env), runQuick(binary, ['--version'], { env, timeoutMs: 6000 })]);
		const models = st.models.length ? [{ id: 'default', label: 'Default' }, ...st.models] : base.models;
		return { ...base, models, binaryPath: binary, version: gver ? parseVersion(gver.stdout + ' ' + gver.stderr) : undefined, loggedIn: st.loggedIn };
	}
	if (id === 'gemini-cli') {
		const ver = runQuick(binary, ['--version'], { env, timeoutMs: 6000 }).then(r => (r ? parseVersion(r.stdout + ' ' + r.stderr) : undefined));
		if (!isAntigravity(binary)) {
			const models = [...base.models, { id: 'pro', label: 'Pro' }, { id: 'flash', label: 'Flash' }];
			return { ...base, label: 'Gemini CLI', models, binaryPath: binary, version: await ver, loggedIn: await checkLogin(id, binary, env) };
		}
		const list = await runQuick(binary, ['models'], { env, timeoutMs: 15_000 });
		const found = parseAntigravityModels(list?.stdout ?? '');
		const signedOut = !!list && /sign in|log ?in|authentication required/i.test(list.stdout + '\n' + list.stderr);
		return { ...base, models: [...base.models, ...found], binaryPath: binary, version: await ver, loggedIn: found.length ? true : signedOut ? false : undefined };
	}
	if (id === 'opencode') {
		// a cold Windows exe can take longer than 6 s the first time; one longer retry beats guessing the major version
		const ver = (await runQuick(binary, ['--version'], { env, timeoutMs: 6000 })) ?? (await runQuick(binary, ['--version'], { env, timeoutMs: 20_000 }));
		const version = ver ? parseVersion(ver.stdout + ' ' + ver.stderr) : undefined;
		return { ...base, models: await listOpenCodeModels(binary, version, env), binaryPath: binary, version, loggedIn: true };
	}
	const [ver, loggedIn] = await Promise.all([runQuick(binary, ['--version'], { env, timeoutMs: 6000 }), checkLogin(id, binary, env)]);
	return { ...base, binaryPath: binary, version: ver ? parseVersion(ver.stdout + ' ' + ver.stderr) : undefined, loggedIn };
}

export async function detectAll(cfg: DetectConfig): Promise<CliAgentInfo[]> {
	return Promise.all(AGENT_IDS.map(id => detectAgent(id, cfg)));
}
