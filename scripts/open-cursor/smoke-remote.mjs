// Opens a folder that lives in WSL the way a Windows user does, and checks what only a remote window can break:
// the server installs itself, the agent runs over there, its edit shows Keep and Undo in the editor, the inline
// edit works, and a file dropped on the chat reaches the model.
// Usage: node smoke-remote.mjs <executable> <distro> <server.tar.gz> <screenshot folder>   (needs playwright-core)
// OC_AUTHORITY, for debugging away from Windows: a remote on this machine such as test+test. <distro> and <server> are ignored.
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [exe, distro, archive, shots] = process.argv.slice(2);
const { _electron: electron } = createRequire(path.join(process.env.PLAYWRIGHT_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const authority = process.env.OC_AUTHORITY ?? `wsl+${distro}`;
const local = !!process.env.OC_AUTHORITY;
const PORT = 18766;
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ms, fn) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) {
		const value = await Promise.resolve(fn()).catch(() => undefined);
		if (value) { return value; }
	}
	throw new Error(`waited ${ms / 1000} s for ${what}`);
};

/** Runs a shell script on the other side; `input` arrives on its stdin. */
const shell = script => local ? ['bash', ['-c', script]] : ['wsl.exe', ['-d', distro, '--exec', 'bash', '-c', script]];
const there = (script, input) => execFileSync(...shell(script), { encoding: 'utf8', input, maxBuffer: 1 << 28 });

const home = there('echo -n "$HOME"').trim();
const root = `${home}/oc-remote-smoke`;
const read = () => there(`cat ${root}/src/math.ts`);
const original = 'export function add(a: number, b: number) {\n  return a + b;\n}\n';
there(`rm -rf ${root} && mkdir -p ${root}/src && cat > ${root}/src/math.ts`, original);
there(`echo dropped-content-42 > ${root}/notes.txt`);
there(`cat > ${root}/server.py`, fs.readFileSync(path.join(import.meta.dirname, 'smoke-remote-server.py')));
// settings that point at a server belong to the machine it runs on
const machine = local ? process.env.OC_MACHINE_SETTINGS : '~/.open-cursor-server/data/Machine/settings.json';
there(`mkdir -p "$(dirname ${machine})" && cat > ${machine}`, JSON.stringify({ 'openCursor.providers.custom.baseUrl': `http://localhost:${PORT}/v1` }));
if (!local) { there(`cat > ${root}/server.tar.gz`, fs.readFileSync(archive)); }

const model = spawn(...shell(`exec python3 ${root}/server.py ${PORT} ${root}/server.tar.gz`), { stdio: ['ignore', 'pipe', 'inherit'] });
let served = '';
model.stdout.on('data', d => { served += d; process.stdout.write(d); });

const profile = process.env.OC_USER_DATA ?? fs.mkdtempSync(path.join(os.tmpdir(), 'oc-remote-'));
fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
if (!local) {
	fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'remote.WSL.serverDownloadUrlTemplate': `http://127.0.0.1:${PORT}/server-\${os}-\${arch}.tar.gz`,
	}));
}
fs.mkdirSync(shots, { recursive: true });

const app = await electron.launch({
	executablePath: exe,
	args: [
		...(process.env.OC_APP_ROOT ? [process.env.OC_APP_ROOT] : []),
		`--user-data-dir=${profile}`, `--extensions-dir=${path.join(profile, 'ext')}`, '--disable-workspace-trust', '--use-mock-keychain', '--password-store=basic', '--skip-welcome',
		`--remote=${authority}`, root,
	],
	env: { ...process.env, ...(process.env.OC_APP_ROOT ? { VSCODE_DEV: '1', VSCODE_SKIP_PRELAUNCH: '1' } : {}) },
	timeout: 120_000,
});
const page = await app.firstWindow({ timeout: 120_000 });
let shot = 0;
const picture = name => page.screenshot({ path: path.join(shots, `${++shot}-${name}.png`) }).catch(() => {});
let failure;
try {
	await page.waitForSelector('.monaco-workbench', { timeout: 120_000 });
	// the chat waits for the extension on the other side, so it doubles as "the server runs"
	const chat = await until('the chat in the remote window', 180_000, async () => {
		for (const f of page.frames()) { if (await f.$('.oc-composer-bar')) { return f; } }
	});
	console.log('connected:', (await page.locator('.statusbar-item[id="status.host"]').textContent()).trim());
	await picture('connected');
	await (await chat.$('.oc-help-back'))?.click();

	await until('the model from the server over there', 40_000, async () => {
		await chat.locator('.oc-composer-bar .oc-chip:not(.oc-mode-chip)').first().click();
		await chat.fill('.oc-menu-search input', 'probe');
		await sleep(600);
		const item = chat.locator('.oc-model-menu .oc-menu-item', { hasText: 'probe-1' }).first();
		if (await item.count()) { await item.click(); return true; }
		await page.keyboard.press('Escape');
		await sleep(1500);
	});
	const ask = async text => {
		await chat.click('.oc-input');
		await page.keyboard.type(text);
		await page.keyboard.press('Enter');
		await sleep(1000);
		await until('the end of the turn', 60_000, async () => !(await chat.$('.oc-send.is-stop')));
		const error = await chat.$$eval('.oc-error', e => e.map(x => x.textContent).join(' '));
		if (error) { throw new Error(error); }
	};
	await ask('Add a cube function.');
	await until('the edit on disk', 10_000, () => /cube/.test(read()));
	const open = async name => {
		await page.keyboard.press(`${mod}+P`);
		await sleep(700);
		await page.keyboard.type(name);
		await sleep(1500);
		await page.keyboard.press('Enter');
		await page.waitForSelector(`.tab.active[aria-label^="${name}"]`, { timeout: 20_000 });
	};
	await open('math.ts');
	await until('Keep in the editor', 15_000, () => page.$('.oc-hunk-btn.oc-keep'));
	await picture('review');
	await page.click('.oc-hunk-btn.oc-undo');
	await until('Undo to restore the file', 15_000, () => read() === original);
	await until('the review to close', 10_000, async () => !(await page.$('.oc-hunk-btn')));
	console.log('agent edit, Keep/Undo and Undo work');

	await page.click('.view-line >> nth=1');
	await page.keyboard.press(`${mod}+K`);
	await page.waitForSelector('.oc-inline-zone', { timeout: 10_000 });
	await page.keyboard.type('inline-probe');
	await page.keyboard.press('Enter');
	await until('the inline edit', 30_000, async () => /b \+ a/.test((await page.$$eval('.view-line', l => l.map(x => x.textContent).join('\n'))).replace(/\u00a0/g, ' ')));
	await picture('inline');
	await page.keyboard.press(`${mod}+Enter`);
	console.log('inline edit works');

	// the workbench names a dragged file with the remote's own scheme
	await chat.locator('.oc-input').evaluate((input, uri) => {
		const data = new DataTransfer();
		data.setData('text/uri-list', uri);
		for (const type of ['dragover', 'drop']) { input.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data })); }
	}, `vscode-remote://${encodeURIComponent(authority)}${root}/notes.txt`);
	await ask('drop-probe');
	await until('the dropped file at the model', 10_000, () => /dropped file reached the model: True/.test(served));
	await picture('dropped');
	if (!local && !/archive requested/.test(served)) { throw new Error('the server was not installed from the release archive'); }
	console.log('remote window works');
} catch (e) {
	failure = e;
	await picture('failure');
}
await Promise.race([app.close().catch(() => {}), sleep(15_000)]);
if (failure) {
	console.error(failure);
	for (const f of fs.readdirSync(path.join(profile, 'logs'), { recursive: true }).filter(f => /WSL|remoteagent|renderer\.log/i.test(f)).slice(0, 6)) {
		console.error(`--- ${f}\n` + fs.readFileSync(path.join(profile, 'logs', f), 'utf8').slice(-3000));
	}
}
model.kill();
process.exit(failure ? 1 : 0);
