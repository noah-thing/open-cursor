/* Plain node test with real server processes: npx esbuild src/mcp/test/connection.test.ts --bundle --platform=node --external:vscode | node */
import { context, dir } from '../../edits/test/fakeVscode';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openConnection } from '../connection';
import { createMcpManager } from '../manager';
import { RestartPlan } from '../restart';

let n = 0;
async function t(name: string, fn: () => Promise<void>) { await fn(); n++; console.log('ok', name); }
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => boolean, ms = 8000) => { for (const end = Date.now() + ms; !fn();) { assert.ok(Date.now() < end, `${what} took too long`); await wait(20); } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Modes: ok; silent (never answers); stubborn (also ignores a closed stdin and SIGTERM); once (stops 200 ms after its first start).
const server = path.join(dir, 'server.js');
const starts = path.join(dir, 'starts');
fs.writeFileSync(starts, '');
fs.writeFileSync(server, `
const fs = require('fs'), mode = process.argv[2];
fs.appendFileSync(${JSON.stringify(starts)}, mode + ' ' + process.pid + '\\n');
if (mode === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
const first = fs.readFileSync(${JSON.stringify(starts)}, 'utf8').split('\\n').filter(l => l.startsWith(mode)).length === 1;
require('readline').createInterface({ input: process.stdin }).on('line', l => {
	const m = JSON.parse(l);
	if (mode === 'silent' || mode === 'stubborn' || m.id === undefined) { return; }
	const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } : { tools: [{ name: 'hello', inputSchema: { type: 'object' } }] };
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
	if (mode === 'once' && first && m.method === 'tools/list') { setTimeout(() => process.exit(1), 200); }
});
`);
const stdio = (mode: string) => new StdioClientTransport({ command: process.execPath, args: [server, mode], stderr: 'pipe' });
const pids = (mode: string) => fs.readFileSync(starts, 'utf8').split('\n').filter(l => l.startsWith(mode)).map(l => Number(l.split(' ')[1]));

(async () => {
	await t('restart plan: growing waits, then off, and a healthy run starts over', async () => {
		const p = new RestartPlan();
		const waits = [p.next(0), p.next(5000), p.next(0), p.next(0)] as number[];
		assert.ok(waits.every((w, i) => i === 0 || w > waits[i - 1]));
		assert.equal(p.next(0), undefined);
		assert.equal(p.next(60_000), undefined);
		assert.equal(p.next(60 * 60_000), waits[0]);
	});

	await t('a server that does not answer in time is ended', async () => {
		const transport = stdio('silent');
		const c = openConnection(transport, 700);
		const pid = transport.pid!;
		assert.ok(alive(pid));
		await assert.rejects(c.ready, /timed out after 1s/);
		await until('ending it', () => !alive(pid));
	});

	await t('closing while it still starts ends it and settles the start', async () => {
		const transport = stdio('silent');
		const c = openConnection(transport, 60_000);
		const failed = assert.rejects(c.ready);
		const pid = transport.pid!;
		await wait(200);
		await c.close();
		await failed;
		assert.ok(!alive(pid));
	});

	await t('on Windows the process tree is ended before the SDK drops the process', async () => {
		for (const now of [false, true]) {
			const transport = stdio('stubborn');
			const c = openConnection(transport, 60_000, 'win32');
			c.ready.catch(() => undefined);
			const pid = transport.pid!;
			await until('its start', () => pids('stubborn').includes(pid));
			const from = Date.now();
			await c.close(now);
			assert.ok(!alive(pid));
			assert.ok(Date.now() - from < (now ? 900 : 1900), 'waited for the SDK');
		}
	});

	await t('manager: a crashed server comes back, and a stop ends one that is still starting', async () => {
		process.env.HOME = dir;
		process.env.SHELL = '/bin/sh';
		fs.mkdirSync(path.join(dir, '.open-cursor'));
		const add = (mode: string) => ({ command: process.execPath, args: [server, mode] });
		fs.writeFileSync(path.join(dir, '.open-cursor', 'mcp.json'), JSON.stringify({ mcpServers: { crash: add('once'), hang: add('silent-too'), good: add('ok') } }));
		fs.writeFileSync(server, fs.readFileSync(server, 'utf8').replace("mode === 'silent' ||", "mode.startsWith('silent') ||"));
		const ctx = context('mcp');
		const mcp = createMcpManager(ctx);
		const status = (name: string) => mcp.getServers().find(s => s.name === name);
		await until('reading the config', () => mcp.getServers().length === 3);
		mcp.getTools();
		await until('the start', () => status('crash')?.status === 'ready');
		await until('the crash', () => status('crash')?.status === 'error');
		assert.equal(mcp.getTools().length, 1);
		await until('the restart', () => status('crash')?.status === 'ready');
		assert.equal(mcp.getTools().length, 2);
		assert.equal(pids('once').length, 2);
		assert.equal(status('hang')?.status, 'starting');
		const hang = pids('silent-too')[0];
		await mcp.setEnabled('hang', false);
		await until('ending it', () => !alive(hang));
		assert.equal(status('hang')?.status, 'disabled');
		for (const s of ctx.subscriptions) { s.dispose(); }
		await until('the shutdown', () => ![...pids('once'), ...pids('ok')].some(alive));
		await wait(1300);
		assert.equal(pids('once').length, 2);
	});

	console.log(`${n} tests passed`);
	process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
