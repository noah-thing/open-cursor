/* Plain node test over real files: npx esbuild src/edits/test/review.test.ts --bundle --platform=node --external:vscode | node */
import { closeAll, context, dir, doc, encodings, run, Uri } from './fakeVscode';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createCheckpoints } from '../checkpoints';
import { createPendingEdits } from '../pendingEdits';
import { registerInlineEdit } from '../../inline/inlineEdit';
import { readTextFile } from '../../cliAgents/util';

let n = 0;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const put = (name: string, content: string | Uint8Array) => { const p = path.join(dir, name); fs.writeFileSync(p, content); return p; };
const uri = (p: string) => Uri.file(p) as any;
const read = (p: string) => fs.readFileSync(p, 'utf8');
const latin1 = (s: string) => Buffer.from(s, 'latin1');
const LINES = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';

/** One window: pending edits, checkpoints and Cmd+K, with a model that answers `answer`. */
function start(name: string, ctx = context(name)) {
	const edits = createPendingEdits(ctx);
	const checkpoints = createCheckpoints(ctx, { onRestore: u => edits.forget(u) });
	let answer = '';
	const model = { id: 'm', maxOutputTokens: 1000 };
	registerInlineEdit(ctx, {
		pendingEdits: edits, context: { getRules: async () => [] },
		registry: { getModel: () => model, getDefaultModel: () => model, async *stream() { yield { type: 'text', text: '```\n' + answer + '\n```\n' }; } },
	} as any);
	return {
		ctx, edits, checkpoints,
		/** What the agent's edit tool does. */
		agent: async (p: string, from: string, to: string) => { const d = await doc(p); await edits.applyContent(uri(p), d.getText().replace(from, to), 'agent', 'chat', undefined, d.getText()); },
		/** Cmd+K on the 0-based lines from..to. */
		inline: async (id: string, p: string, from: number, to: number, code: string) => {
			answer = code;
			await run('openCursor.inline.submit', { sessionId: id, uri: Uri.file(p).toString(), selection: { startLine: from, startCol: 0, endLine: to, endCol: 1 }, prompt: 'x' });
		},
		type: async (p: string, from: string, to: string) => { const d = await doc(p); const i = d.getText().indexOf(from); d.edit(i, i + from.length, to); await wait(130); },
		pending: (p: string) => edits.getHunks(uri(p)).map(h => h.removedLines.join('|')),
	};
}

async function t(name: string, fn: () => Promise<void>) { closeAll(); encodings.clear(); await fn(); n++; console.log('ok', name); }

(async () => {
	await t('Cmd+K: Accept keeps that edit and leaves the agent changes with a working Undo', async () => {
		const w = start('a');
		const p = put('a.ts', LINES);
		await w.agent(p, 'two', 'TWO agent');
		await w.agent(p, 'seven', 'SEVEN agent');
		await w.inline('s', p, 3, 3, 'four inline\nand more');
		assert.equal(w.pending(p).length, 3);
		await run('openCursor.inline.accept', 's');
		assert.deepEqual(w.pending(p), ['two', 'seven']);
		assert.ok(!(await doc(p)).isDirty);
		await w.edits.rejectFile(uri(p));
		assert.equal(read(p), LINES.replace('four', 'four inline\nand more'));
	});

	await t('Cmd+K: alone in a file, Accept ends the review with what the user typed meanwhile', async () => {
		const w = start('b');
		const p = put('b.ts', LINES);
		await w.inline('s', p, 1, 1, 'two inline');
		await w.type(p, 'eight', 'eight typed');
		await run('openCursor.inline.accept', 's');
		assert.equal(w.edits.getFiles().length, 0);
		assert.equal(read(p), LINES.replace('two', 'two inline').replace('eight', 'eight typed'));
	});

	await t('Cmd+K: on lines the agent changed, the change stays pending and Undo gives the first text back', async () => {
		const w = start('c');
		const p = put('c.ts', LINES);
		await w.agent(p, 'two\nthree', 'TWO\nTHREE');
		await w.inline('s', p, 1, 1, 'TWO inline');
		await run('openCursor.inline.accept', 's');
		assert.deepEqual(w.pending(p), ['two|three']);
		await w.edits.rejectFile(uri(p));
		assert.equal(read(p), LINES);
	});

	await t('Cmd+K: two in one file are accepted one at a time', async () => {
		const w = start('d');
		const p = put('d.ts', LINES.replace(/\n/g, '\r\n'));
		await w.inline('s1', p, 1, 1, 'two inline');
		await w.inline('s2', p, 5, 5, 'six inline');
		await run('openCursor.inline.accept', 's1');
		assert.deepEqual(w.pending(p), ['six']);
		await run('openCursor.inline.reject', 's2');
		assert.equal(w.edits.getFiles().length, 0);
		assert.equal((await doc(p)).getText(), LINES.replace('two', 'two inline').replace(/\n/g, '\r\n'));
	});

	await t('Cmd+K: an agent that joins later, and a result the user changed before Accept', async () => {
		const w = start('e');
		const p = put('e.ts', LINES);
		await w.inline('s', p, 1, 1, 'two inline');
		await w.agent(p, 'seven', 'SEVEN agent');
		await w.type(p, 'two inline', 'two by hand');
		await run('openCursor.inline.accept', 's');
		// both the text around the edit and the edit itself changed, so it cannot be found and all of it stays pending
		assert.equal(w.edits.getFiles().length, 1);
		await w.edits.rejectFile(uri(p));
		assert.equal(read(p), LINES);

		await w.agent(p, 'seven', 'SEVEN agent');
		await w.inline('s2', p, 1, 1, 'two inline');
		await w.type(p, 'two inline', 'two by hand');
		await run('openCursor.inline.accept', 's2');
		assert.deepEqual(w.pending(p), ['seven']);
		await w.edits.rejectFile(uri(p));
		assert.equal(read(p), LINES.replace('two', 'two by hand'));
	});

	await t('Cmd+K: in a file the agent created, the file stays one pending change', async () => {
		const w = start('f');
		const p = path.join(dir, 'f.ts');
		await w.edits.applyContent(uri(p), 'a\n\nb\n', 'agent', 'chat', undefined, null);
		await w.inline('s', p, 2, 2, 'b inline');
		await run('openCursor.inline.accept', 's');
		assert.equal(w.edits.getFiles()[0].isNew, true);
		await w.edits.rejectFile(uri(p));
		assert.ok(!fs.existsSync(p));
	});

	await t('new file: undoing one part after keeping another does not delete it', async () => {
		const w = start('g');
		const p = path.join(dir, 'g.ts');
		await w.edits.applyContent(uri(p), 'import x\n\nfoo()\n', 'agent', 'chat', undefined, null);
		const [first] = w.edits.getHunks(uri(p));
		await w.edits.acceptHunk(uri(p), first.id);
		await w.edits.rejectHunk(uri(p), w.edits.getHunks(uri(p))[0].id);
		assert.equal(read(p), 'import x\n');
	});

	await t('CLI agent: a file that is not UTF-8 gets no review and keeps its bytes', async () => {
		const w = start('h');
		const p = put('h.txt', latin1('h\xe5ll\r\nx\r\n'));
		assert.equal(readTextFile(p), 'skip');
		const before = fs.readFileSync(p);
		fs.writeFileSync(p, latin1('h\xe5ll\r\nchanged\r\n'));
		await assert.rejects(w.edits.applyContent(uri(p), new TextDecoder().decode(fs.readFileSync(p)), 'agent', 'chat', before.toString('utf8')), /not valid UTF-8/);
		assert.equal(w.edits.getFiles().length, 0);
		assert.equal(hex(fs.readFileSync(p)), hex(latin1('h\xe5ll\r\nchanged\r\n')));
		// also when the user opened it in the right encoding: the CLI path still read it as UTF-8
		closeAll(); encodings.set(p, 'windows1252');
		await assert.rejects(w.edits.applyContent(uri(p), new TextDecoder().decode(fs.readFileSync(p)), 'agent', 'chat'), /not valid UTF-8/);
	});

	await t('CLI agent: a file it converted to UTF-8 gets no Undo built from git output that lost characters', async () => {
		const w = start('h2');
		const p = put('h2.txt', 'håll\nchanged\n');
		await assert.rejects(w.edits.applyContent(uri(p), 'håll\nchanged\n', 'agent', 'chat', 'h\ufffdll\n'), /earlier text could not be read/);
		assert.equal(w.edits.getFiles().length, 0);
		assert.equal(read(p), 'håll\nchanged\n');
		// a new file has no earlier text
		await w.edits.applyContent(uri(p), 'håll\nchanged\n', 'agent', 'chat', null);
		assert.equal(w.edits.getFiles()[0].isNew, true);
	});

	await t('own tools: a Windows-1252 file open in that encoding is edited, undone and undeleted exactly', async () => {
		const w = start('i');
		const bytes = latin1('h\xe5ll\r\nx\r\n');
		const p = put('i.txt', bytes);
		encodings.set(p, 'windows1252');
		await w.agent(p, 'x', '\xe4');
		assert.equal(w.pending(p).length, 1);
		const id = w.checkpoints.begin('chat', 'm');
		await w.edits.rejectFile(uri(p));
		assert.equal(hex(fs.readFileSync(p)), hex(bytes));
		w.checkpoints.capture(id, uri(p), (await doc(p)).getText());
		await w.edits.deleteFile(uri(p), 'chat');
		await w.edits.rejectFile(uri(p));
		assert.equal(hex(fs.readFileSync(p)), hex(bytes));
		await w.edits.deleteFile(uri(p), 'chat');
		await w.checkpoints.restore('chat', id);
		assert.equal(hex(fs.readFileSync(p)), hex(bytes));
	});

	await t('CLI agent: a BOM shows no change on line 1 and is there once after Undo', async () => {
		const w = start('j');
		const text = '\ufeffusing A;\r\nclass B {}\r\n';
		const p = put('j.cs', text);
		const original = readTextFile(p) as string;
		fs.writeFileSync(p, text.replace('B', 'C'));
		await w.edits.applyContent(uri(p), new TextDecoder().decode(fs.readFileSync(p)), 'agent', 'chat', original);
		assert.deepEqual(w.pending(p), ['class B {}']);
		await w.edits.rejectFile(uri(p));
		assert.equal(read(p), text);
	});

	for (const [kind, text] of [['CRLF and BOM', '\ufeffa\r\nb\r\n'], ['mixed endings', 'a\r\nb\nc\r\n'], ['plain LF', 'a\nb\n']]) {
		await t(`deleted file, ${kind}: Undo, Undo after a reload and checkpoint restore give the same bytes`, async () => {
			const p = put('k.txt', text);
			const w = start('k' + kind);
			await w.edits.deleteFile(uri(p), 'chat');
			assert.ok(!fs.existsSync(p));
			await w.edits.rejectFile(uri(p));
			assert.equal(read(p), text);

			closeAll();
			await w.agent(p, 'b', 'B'); // edited first, then deleted
			await w.edits.deleteFile(uri(p), 'chat');
			await wait(400); // saved for the next window
			closeAll();
			const next = start('k' + kind, w.ctx);
			await wait(50);
			assert.equal(next.edits.getFiles()[0]?.deleted, true);
			await next.edits.rejectFile(uri(p));
			assert.equal(read(p), text);
			await wait(400);
			const store = path.join(dir, 'storage', 'k' + kind, 'pending-edits');
			assert.deepEqual(fs.existsSync(store) ? fs.readdirSync(store) : [], []);

			closeAll();
			const id = next.checkpoints.begin('chat', 'm');
			next.checkpoints.capture(id, uri(p), (await doc(p)).getText());
			await next.edits.deleteFile(uri(p), 'chat');
			await next.checkpoints.restore('chat', id);
			assert.equal(read(p), text);
		});
	}

	await t('checkpoint: a file that still exists goes back through the editor, BOM once', async () => {
		const w = start('l');
		const text = '\ufeffa\r\nb\r\n';
		const p = put('l.cs', text);
		const id = w.checkpoints.begin('chat', 'm');
		w.checkpoints.capture(id, uri(p), readTextFile(p) as string);
		fs.writeFileSync(p, text.replace('b', 'c'));
		assert.deepEqual(await w.checkpoints.restore('chat', id), { files: 1 });
		assert.equal(read(p), text);
	});

	await t('review saved by an older version: a damaged original is dropped', async () => {
		const p = put('m.txt', latin1('h\xe5ll\nnew\n'));
		const ctx = context('m');
		await ctx.workspaceState.update('openCursor.pendingEdits.v1', [{ uri: Uri.file(p).toString(), original: 'h\ufffdll\nold\n', existed: true, deleted: false, source: 'agent' }]);
		const w = start('m', ctx);
		await wait(50);
		assert.equal(w.edits.getFiles().length, 0);
	});

	await t('untitled document: Undo works without a file', async () => {
		const w = start('o');
		const u = Uri.from({ scheme: 'untitled', path: 'Untitled-1' }) as any;
		await w.edits.applyContent(u, 'hello\n', 'inline').catch(() => undefined);
		await w.edits.rejectFile(u);
		assert.equal(w.edits.getFiles().length, 0);
	});

	console.log(`${n} tests passed`);
	process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
