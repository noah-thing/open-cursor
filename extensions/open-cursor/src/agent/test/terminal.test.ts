import Module from 'module';
import { assert, done, test } from './harness';

interface FakeTerminal { shellIntegration?: unknown; exitStatus?: unknown; creationOptions: object; show(): void; dispose(): void; sendText(): void }

const terminals: FakeTerminal[] = [];
const inTerminal: string[] = [];
const integrationListeners = new Set<(e: unknown) => void>();
const endListeners = new Set<(e: unknown) => void>();
const on = (set: Set<(e: unknown) => void>) => (f: (e: unknown) => void) => { set.add(f); return { dispose: () => set.delete(f) }; };
const fake = {
	env: { shell: '/bin/sh' },
	ThemeIcon: class { },
	workspace: {},
	window: {
		createTerminal: (creationOptions: object) => {
			const t: FakeTerminal = { creationOptions, show() { }, dispose() { }, sendText() { } };
			terminals.push(t);
			return t;
		},
		onDidCloseTerminal: on(new Set()),
		onDidChangeTerminalShellIntegration: on(integrationListeners),
		onDidEndTerminalShellExecution: on(endListeners),
	},
};
const m = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const original = m._load;
m._load = function (request: string, ...rest: unknown[]) { return request === 'vscode' ? fake : original.call(this, request, ...rest); };

function startShell(t: FakeTerminal): void {
	const shellIntegration = {
		executeCommand: (line: string) => {
			inTerminal.push(line);
			const execution = { async *read() { yield 'from terminal'; } };
			setTimeout(() => endListeners.forEach(f => f({ execution, exitCode: 0 })), 0);
			return execution;
		},
	};
	t.shellIntegration = shellIntegration;
	integrationListeners.forEach(f => f({ terminal: t, shellIntegration }));
}

// the runner waits for seconds; here a second passes in ten milliseconds
const realTimeout = globalThis.setTimeout;
const fast = ((f: () => void, ms = 0) => realTimeout(f, ms >= 1000 && ms < 10_000 ? ms / 100 : ms)) as typeof setTimeout;

test('a shell that starts slowly is used once it is ready, and nothing runs twice', async () => {
	globalThis.setTimeout = fast;
	try {
		const { TerminalRunner } = await import('../tools/terminal');
		const runner = new TerminalRunner();
		const run = (command: string, signal = new AbortController().signal) => runner.run({ command, cwd: '/tmp', cwdExplicit: false, timeoutMs: 20_000, signal });
		for (const word of ['one', 'two', 'three']) {
			const r = await run(`echo ${word}`);
			assert.equal(r.via, 'process');
			assert.match(r.output, new RegExp(word));
		}
		assert.equal(terminals.length, 1);
		assert.deepEqual(inTerminal, []);
		startShell(terminals[0]);
		const late = await run('echo four');
		assert.deepEqual([late.via, late.output, late.exitCode], ['terminal', 'from terminal', 0]);
		assert.deepEqual(inTerminal, ['echo four']);
		runner.dispose();
	} finally { globalThis.setTimeout = realTimeout; }
});

test('stopping while the shell starts does not run the command', async () => {
	globalThis.setTimeout = fast;
	try {
		const { TerminalRunner } = await import('../tools/terminal');
		const runner = new TerminalRunner();
		const ac = new AbortController();
		const r = runner.run({ command: 'echo no', cwd: '/tmp', cwdExplicit: false, timeoutMs: 20_000, signal: ac.signal });
		ac.abort();
		assert.deepEqual([(await r).aborted, (await r).output], [true, '']);
		runner.dispose();
	} finally { globalThis.setTimeout = realTimeout; }
});

void done('terminal');
