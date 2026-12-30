// Runs every unit test of the extension in plain node, several files at a time: npm test [part of a path]
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const filter = process.argv[2] ?? '';
const files = ['src', 'webview/src']
	.flatMap(d => fs.readdirSync(path.join(root, d), { recursive: true }).map(f => path.join(d, f)))
	.filter(f => /\.test\.tsx?$/.test(f) && f.includes(filter))
	.sort();
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-test-'));
// vscode is left out of the bundle; a test that needs it brings its own stand-in
const run = (args, env = {}) => new Promise(resolve => {
	const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
	let text = '';
	child.stdout.on('data', d => { text += d; });
	child.stderr.on('data', d => { text += d; });
	child.on('close', code => resolve({ code, text }));
});
let failed = 0;
const report = (name, r) => {
	const bad = r.code !== 0;
	failed += bad ? 1 : 0;
	console.log(`${bad ? 'FAIL' : 'ok  '} ${name}`);
	if (bad) { console.log(r.text.trimEnd().split('\n').slice(-60).join('\n')); }
};
const queue = [...files];
await Promise.all(Array.from({ length: Math.max(2, os.availableParallelism() - 1) }, async () => {
	for (let f = queue.shift(); f; f = queue.shift()) {
		const outfile = path.join(out, f.replace(/[\\/]/g, '_') + '.cjs');
		try {
			await build({ entryPoints: [path.join(root, f)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], logLevel: 'silent', absWorkingDir: root });
			report(f, await run([outfile]));
		} catch (e) {
			report(f, { code: 1, text: String(e?.message ?? e) });
		}
	}
}));
// recorded CLI runs need a second bundle beside them, so they have their own runner
const replay = 'src/cliAgents/test/run.mjs';
if (replay.includes(filter)) { report(replay, await run([path.join(root, replay)])); }
fs.rmSync(out, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
