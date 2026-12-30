/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Command runner: a reusable "OpenCursor" VS Code terminal using shell integration, with a
 *  child_process fallback when shell integration is not available.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { OutputBuffer } from './outputBuffer';
import { cdLine, shellKind, windowsShellArgs } from './shellSyntax';

export interface RunOptions {
	readonly command: string;
	readonly cwd: string;
	/** True when the user gave an explicit cwd (otherwise the shell keeps its own session cwd). */
	readonly cwdExplicit: boolean;
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
	onOutput?(textSoFar: string): void;
}

export interface RunResult {
	output: string;
	exitCode?: number;
	timedOut: boolean;
	aborted: boolean;
	via: 'terminal' | 'process';
}

const TERMINAL_NAME = 'OpenCursor';
const SI_WAIT_MS = 3000;
/** Commands in a row that waited for shell integration in vain before the next ones stop waiting. */
const SI_MAX_MISSES = 2;
const ENV = { PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', CI: '1' };

function waitForShellIntegration(terminal: vscode.Terminal, ms: number): Promise<vscode.TerminalShellIntegration | undefined> {
	if (terminal.shellIntegration) { return Promise.resolve(terminal.shellIntegration); }
	return new Promise(resolve => {
		const timer = setTimeout(() => { sub.dispose(); resolve(terminal.shellIntegration); }, ms);
		const sub = vscode.window.onDidChangeTerminalShellIntegration(e => {
			if (e.terminal === terminal) {
				clearTimeout(timer);
				sub.dispose();
				resolve(e.shellIntegration);
			}
		});
	});
}

export class TerminalRunner implements vscode.Disposable {
	private terminal: vscode.Terminal | undefined;
	private chain: Promise<unknown> = Promise.resolve();
	private readonly disposables: vscode.Disposable[] = [];
	private misses = 0;

	constructor() {
		this.disposables.push(vscode.window.onDidCloseTerminal(t => {
			if (t === this.terminal) { this.terminal = undefined; }
		}));
	}

	/** Foreground commands are serialised: one shell, one command at a time. */
	run(opts: RunOptions): Promise<RunResult> {
		const next = this.chain.then(() => this.runNow(opts), () => this.runNow(opts));
		this.chain = next.catch(() => undefined);
		return next;
	}

	private async runNow(opts: RunOptions): Promise<RunResult> {
		if (opts.signal.aborted) { return { output: '', timedOut: false, aborted: true, via: 'process' }; }
		// A shell that starts slowly (a heavy profile) keeps its terminal and is used as soon as it reports in,
		// also after the waiting has stopped.
		if (opts.cwd && (this.misses < SI_MAX_MISSES || this.terminal?.shellIntegration)) {
			let ready: { terminal: vscode.Terminal; si: vscode.TerminalShellIntegration } | undefined;
			try {
				const terminal = this.getTerminal(opts.cwd);
				const si = await waitForShellIntegration(terminal, SI_WAIT_MS);
				if (si) { ready = { terminal, si }; }
			} catch { /* no terminal: the process below runs it */ }
			if (opts.signal.aborted) { return { output: '', timedOut: false, aborted: true, via: 'terminal' }; }
			this.misses = ready ? 0 : this.misses + 1;
			if (ready) { return this.runWithIntegration(ready.terminal, ready.si, opts); }
		}
		return this.runWithProcess(opts);
	}

	private getTerminal(cwd: string): vscode.Terminal {
		if (!this.terminal || this.terminal.exitStatus !== undefined) {
			this.terminal = vscode.window.createTerminal({ name: TERMINAL_NAME, cwd, env: ENV, isTransient: true, iconPath: new vscode.ThemeIcon('sparkle') });
			this.terminal.show(true);
		}
		return this.terminal;
	}

	private async runWithIntegration(terminal: vscode.Terminal, si: vscode.TerminalShellIntegration, opts: RunOptions): Promise<RunResult> {
		let line = opts.command;
		const current = si.cwd?.fsPath;
		if (opts.cwdExplicit && current !== opts.cwd) {
			const shellPath = (terminal.creationOptions as vscode.TerminalOptions).shellPath ?? vscode.env.shell;
			line = cdLine(shellKind(shellPath), opts.cwd, opts.command);
		}
		const exec = si.executeCommand(line);
		const output = new OutputBuffer(opts.onOutput);
		const exited = new Promise<number | undefined>(resolve => {
			const sub = vscode.window.onDidEndTerminalShellExecution(e => {
				if (e.execution === exec) { sub.dispose(); resolve(e.exitCode); }
			});
			const closed = vscode.window.onDidCloseTerminal(t => {
				if (t === terminal) { closed.dispose(); sub.dispose(); resolve(undefined); }
			});
		});
		const reader = (async () => {
			try {
				for await (const chunk of exec.read()) {
					output.add(chunk);
				}
			} catch {
				// terminal disposed
			}
		})();
		const finished = Promise.all([reader, exited]).then(([, code]) => ({ kind: 'done' as const, code }));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<{ kind: 'timeout' }>(res => { timer = setTimeout(() => res({ kind: 'timeout' }), opts.timeoutMs); });
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<{ kind: 'abort' }>(res => { onAbort = () => res({ kind: 'abort' }); opts.signal.addEventListener('abort', onAbort, { once: true }); });
		const outcome = await Promise.race([finished, timeout, aborted]);
		clearTimeout(timer);
		if (onAbort) { opts.signal.removeEventListener('abort', onAbort); }
		if (outcome.kind !== 'done') {
			terminal.sendText('\u0003', false);
			// give the shell a moment to report the interrupted command
			const ended = await Promise.race([finished.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), 5000))]);
			if (!ended && this.terminal === terminal) {
				// the program ignored Ctrl-C; the next command would be typed into it, so start a fresh shell
				this.terminal = undefined;
				terminal.dispose();
			}
			return { output: output.close(), timedOut: outcome.kind === 'timeout', aborted: outcome.kind === 'abort', exitCode: undefined, via: 'terminal' };
		}
		return { output: output.close(), exitCode: outcome.code, timedOut: false, aborted: false, via: 'terminal' };
	}

	private runWithProcess(opts: RunOptions): Promise<RunResult> {
		return new Promise(resolve => {
			const win = process.platform === 'win32';
			// on Windows the shell the prompt names, so PowerShell syntax does not reach cmd.exe
			const shell = win ? vscode.env.shell || 'powershell.exe' : process.env.SHELL || '/bin/sh';
			const { args, verbatim } = win ? windowsShellArgs(shell, opts.command) : { args: ['-l', '-c', opts.command], verbatim: false };
			const child = win
				// CHERE_INVOKING keeps an MSYS2 or Cygwin login shell in the folder it was started in
				? spawn(shell, args, { cwd: opts.cwd, windowsHide: true, windowsVerbatimArguments: verbatim, env: { ...process.env, ...ENV, CHERE_INVOKING: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
				: spawn(shell, args, { cwd: opts.cwd, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
			const output = new OutputBuffer(opts.onOutput);
			let timedOut = false;
			let aborted = false;
			let settled = false;
			const kill = () => {
				const stop = (sig: NodeJS.Signals) => {
					if (win) {
						// child.kill() only ends the shell; /T takes down what it started.
						if (child.pid) { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill(sig)); }
					} else if (child.pid) { process.kill(-child.pid, sig); } else { child.kill(sig); }
				};
				try {
					stop('SIGTERM');
					setTimeout(() => { try { stop('SIGKILL'); } catch { /* gone */ } }, 2000).unref();
				} catch { /* already exited */ }
			};
			const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
			const onAbort = () => { aborted = true; kill(); };
			opts.signal.addEventListener('abort', onAbort, { once: true });
			for (const stream of [child.stdout, child.stderr]) {
				stream?.setEncoding('utf8');
				stream?.on('data', (d: string) => output.add(d));
			}
			const finish = (code: number | null) => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timer);
				opts.signal.removeEventListener('abort', onAbort);
				resolve({ output: output.close(), exitCode: code ?? undefined, timedOut, aborted, via: 'process' });
			};
			child.on('error', err => { output.add(`\n${err.message}`); finish(-1); });
			child.on('close', code => finish(code));
		});
	}

	/** Start a long running command in its own visible terminal and return after a short look at its output. */
	async startBackground(command: string, cwd: string, signal: AbortSignal): Promise<{ terminalName: string; initialOutput: string }> {
		const name = `OpenCursor: ${command.replace(/\s+/g, ' ').slice(0, 30)}`;
		const t = vscode.window.createTerminal({ name, cwd, env: ENV, iconPath: new vscode.ThemeIcon('sparkle') });
		t.show(true);
		const si = await waitForShellIntegration(t, SI_WAIT_MS);
		if (!si) {
			t.sendText(command, true);
			return { terminalName: name, initialOutput: '' };
		}
		const exec = si.executeCommand(command);
		const out = new OutputBuffer();
		const sample = (async () => {
			try { for await (const c of exec.read()) { out.add(c); } } catch { /* closed */ }
		})();
		await Promise.race([sample, new Promise(r => setTimeout(r, 2500)), new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }))]);
		return { terminalName: name, initialOutput: out.close() };
	}

	/** Show a command the user asked to run (webview "run in terminal"). */
	runForUser(command: string): void {
		const t = this.terminal && this.terminal.exitStatus === undefined ? this.terminal : this.getTerminal(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd());
		t.show();
		t.sendText(command, true);
	}

	dispose(): void {
		this.disposables.forEach(d => d.dispose());
		this.terminal?.dispose();
	}
}

let shared: TerminalRunner | undefined;
export function getTerminalRunner(): TerminalRunner {
	shared ??= new TerminalRunner();
	return shared;
}
export function disposeTerminalRunner(): void {
	shared?.dispose();
	shared = undefined;
}
