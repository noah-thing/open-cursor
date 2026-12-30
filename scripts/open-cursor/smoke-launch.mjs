// Starts a packaged OpenCursor like a new user would, with an empty profile, and checks what it shows:
// the window opens, the chat is there, search has its ripgrep, and nothing starts Copilot or asks for an account.
// Usage: node smoke-launch.mjs <executable> <resources/app folder> <screenshot.png>   (needs playwright-core)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [exe, appRoot, screenshot] = process.argv.slice(2);
const { _electron: electron } = createRequire(path.join(process.env.PLAYWRIGHT_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const rg = path.join(appRoot, 'node_modules.asar.unpacked/@vscode/ripgrep-universal/bin');
if (!fs.existsSync(rg) || !fs.readdirSync(rg).some(d => fs.readdirSync(path.join(rg, d)).some(f => /^rg(\.exe)?$/.test(f)))) {
	throw new Error(`no ripgrep under ${rg}`);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-launch-'));
const folder = path.join(home, 'project');
fs.mkdirSync(folder);
fs.writeFileSync(path.join(folder, 'hello.ts'), 'export const hello = 1;\n');
const app = await electron.launch({
	executablePath: exe,
	args: [
		`--user-data-dir=${path.join(home, 'user')}`, `--extensions-dir=${path.join(home, 'ext')}`, '--disable-workspace-trust', '--use-mock-keychain', '--password-store=basic',
		...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []), folder,
	],
	timeout: 120_000,
});
let failure;
try {
	const page = await app.firstWindow({ timeout: 120_000 });
	await page.waitForSelector('.monaco-workbench', { timeout: 120_000 });
	let chat;
	for (let i = 0; i < 240 && !chat; i++) {
		for (const f of page.frames()) {
			if (await f.$('.oc-app').catch(() => null)) { chat = f; }
		}
		await sleep(500);
	}
	if (!chat) { throw new Error('the OpenCursor chat did not appear'); }
	await sleep(5000);
	const shell = await page.evaluate(() => {
		const visible = [...document.querySelectorAll('.monaco-workbench *')].filter(e => e.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) && e.getClientRects().length);
		return visible.flatMap(e => [e.getAttribute('aria-label'), e.getAttribute('title'), ...[...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent)]).filter(Boolean);
	});
	const leaks = [...new Set(shell.filter(t => /copilot|sign in to use|agents window|open in agents/i.test(t)))];
	if (leaks.length) { throw new Error('VS Code AI features are showing: ' + leaks.slice(0, 5).join(' | ')); }
	const logs = path.join(home, 'user', 'logs');
	const agentHost = fs.readdirSync(logs, { recursive: true }).filter(f => path.basename(f) === 'agenthost.log');
	if (agentHost.length) { throw new Error('the Copilot agent process was started'); }
	console.log('window, chat and search are there; no Copilot');
} catch (e) {
	failure = e;
}
if (screenshot) {
	const page = app.windows()[0];
	await page?.screenshot({ path: screenshot }).catch(() => {});
}
await Promise.race([app.close().catch(() => {}), sleep(15_000)]);
if (failure) { console.error(failure); }
process.exit(failure ? 1 : 0);
