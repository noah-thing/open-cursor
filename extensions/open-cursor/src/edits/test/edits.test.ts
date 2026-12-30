/* Plain node test: bundle + run with `npm run test:edits` or
   npx esbuild src/edits/test/edits.test.ts --bundle --platform=node | node */
import assert from 'node:assert/strict';
import { computeHunks, foldAccept, foldEdit, applyReject, minimalEdit, minimalRawEdit, norm, withEol } from '../hunks';
import { stripBom, unsafeEncoding, unsafeToReview } from '../encoding';
import { planRestore, rawHashOf, type CheckpointRecord } from '../checkpointLogic';
import { bytesBehind, bytesFor, says, snapshotOf } from '../snapshot';

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name); };

const orig = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', ''].join('\n');
const cur = ['a', 'B', 'B2', 'c', 'd', 'e', 'f', 'g', 'h', 'i', ''].join('\n');

t('hunks: positions and content', () => {
	const hs = computeHunks(orig, cur);
	assert.equal(hs.length, 2);
	assert.deepEqual(hs[0].removedLines, ['b']);
	assert.deepEqual(hs[0].addedLines, ['B', 'B2']);
	assert.equal(hs[0].curStart, 1);
	assert.equal(hs[0].curCount, 2);
	assert.equal(hs[1].origCount, 0);
	assert.deepEqual(hs[1].addedLines, ['i']);
	assert.equal(computeHunks(orig, orig).length, 0);
});

t('accept folds into original until equal', () => {
	let o = orig;
	for (let i = 0; i < 2; i++) {
		o = foldAccept(o, computeHunks(o, cur)[0]);
	}
	assert.equal(o, cur);
	assert.equal(computeHunks(o, cur).length, 0);
});

t('reject reverts to original until equal', () => {
	let c = cur;
	for (let i = 0; i < 2; i++) {
		c = applyReject(c, computeHunks(orig, c)[0]);
	}
	assert.equal(c, orig);
});

t('mixed accept + reject ends equal', () => {
	const [h1, h2] = computeHunks(orig, cur);
	const o2 = foldAccept(orig, h1);
	const c2 = applyReject(cur, computeHunks(o2, cur).find(h => h.id === h2.id)!);
	assert.equal(o2, c2);
});

t('ids stay stable when unrelated hunk resolved', () => {
	const [h1, h2] = computeHunks(orig, cur);
	const o2 = foldAccept(orig, h1);
	const after = computeHunks(o2, cur);
	assert.equal(after.length, 1);
	assert.equal(after[0].id, h2.id);
	const c2 = applyReject(cur, h1);
	assert.equal(computeHunks(orig, c2)[0].id, h2.id);
});

t('identical hunks get distinct ids', () => {
	const o = 'x\nm\nx\nm\nx\n';
	const c = 'x\nm\nNEW\nx\nm\nNEW\nx\n';
	const hs = computeHunks(o, c);
	assert.equal(hs.length, 2);
	assert.notEqual(hs[0].id, hs[1].id);
});

t('deletion and new file', () => {
	const hs = computeHunks('a\nb\nc\n', 'a\nc\n');
	assert.equal(hs.length, 1);
	assert.equal(hs[0].curCount, 0);
	assert.deepEqual(hs[0].removedLines, ['b']);
	assert.equal(applyReject('a\nc\n', hs[0]), 'a\nb\nc\n');
	const nf = computeHunks('', 'hello\nworld\n');
	assert.equal(nf.length, 1);
	assert.equal(applyReject('hello\nworld\n', nf[0]), '');
});

t('CRLF is normalised', () => {
	assert.equal(computeHunks('a\r\nb\r\n', 'a\nb\n').length, 0);
	assert.equal(withEol('a\nb', '\r\n'), 'a\r\nb');
	assert.equal(norm('a\r\nb\rc'), 'a\nb\nc');
});

t('minimalEdit', () => {
	const m = minimalEdit('hello world', 'hello brave world')!;
	assert.equal('hello world'.slice(0, m.start) + m.text + 'hello world'.slice(m.end), 'hello brave world');
	assert.equal(minimalEdit('same', 'same'), undefined);
	const crlf = minimalEdit('a\r\nb\r\n', 'a\r\nc\r\n')!;
	assert.equal('a\r\nb\r\n'.slice(0, crlf.start) + crlf.text + 'a\r\nb\r\n'.slice(crlf.end), 'a\r\nc\r\n');
});

t('checkpoint restore picks earliest before-content at or after target', () => {
	const recs: CheckpointRecord[] = [
		{ id: 'c1', files: { 'file:///a': 'h-a0', 'file:///new': null } },
		{ id: 'c2', files: { 'file:///a': 'h-a1', 'file:///b': 'h-b1' } },
		{ id: 'c3', files: { 'file:///b': 'h-b2', 'file:///c': null } },
	];
	const p1 = planRestore(recs, 'c1')!;
	assert.equal(p1.get('file:///a'), 'h-a0');
	assert.equal(p1.get('file:///new'), null);
	assert.equal(p1.get('file:///b'), 'h-b1');
	assert.equal(p1.get('file:///c'), null);
	const p2 = planRestore(recs, 'c2')!;
	assert.equal(p2.get('file:///a'), 'h-a1');
	assert.equal(p2.has('file:///new'), false);
	assert.equal(p2.get('file:///b'), 'h-b1');
	const p3 = planRestore(recs, 'c3')!;
	assert.equal(p3.get('file:///b'), 'h-b2');
	assert.equal(planRestore(recs, 'nope'), undefined);
});

const apply = (old: string, m: { start: number; end: number; text: string } | undefined) => m ? old.slice(0, m.start) + m.text + old.slice(m.end) : old;

t('raw edit: mixed endings keep untouched lines', () => {
	const old = 'a\r\nb\nc\r\nd\ne';
	const m = minimalRawEdit(old, 'a\nb\nc\nD\ne', '\r\n');
	assert.equal(apply(old, m), 'a\r\nb\nc\r\nD\ne');
});

t('raw edit: inserted lines match the surrounding ending', () => {
	const old = 'a\r\nb\r\nc\n';
	assert.equal(apply(old, minimalRawEdit(old, 'a\nb\nX\nY\nc\n', '\n')), 'a\r\nb\r\nX\r\nY\r\nc\n');
	const lf = 'a\nb\nc\n';
	assert.equal(apply(lf, minimalRawEdit(lf, 'a\nX\nb\nc\n', '\r\n')), 'a\nX\nb\nc\n');
});

t('raw edit: unchanged and pure CRLF', () => {
	assert.equal(minimalRawEdit('a\r\nb', 'a\nb', '\r\n'), undefined);
	const old = 'a\r\nb\r\n';
	assert.equal(apply(old, minimalRawEdit(old, 'a\nB\n', '\r\n')), 'a\r\nB\r\n');
});

t('raw edit: a lone CR line keeps its ending', () => {
	const old = 'a\r\nb\rc\r\nd';
	assert.equal(apply(old, minimalRawEdit(old, 'a\nb\nC\nd', '\n')), 'a\r\nb\rC\r\nd');
	assert.equal(apply(old, minimalRawEdit(old, 'a\nb\nX\nc\nd', '\n')), 'a\r\nb\rX\rc\r\nd');
	assert.equal(minimalRawEdit('a\rb', 'a\nb', '\n'), undefined);
});

t('raw edit: an edit on the first line of a CRLF file keeps CRLF', () => {
	const old = 'a\r\nb\r\n';
	assert.equal(apply(old, minimalRawEdit(old, 'X\nY\nb\n', '\n')), 'X\r\nY\r\nb\r\n');
});

t('encoding: utf8, bom, latin1, utf16', () => {
	const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));
	assert.equal(unsafeEncoding(enc('håll å fäll')), null);
	assert.equal(unsafeEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])), null);
	assert.ok(unsafeEncoding(new Uint8Array(Buffer.from('håll', 'latin1'))));
	assert.ok(unsafeEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00])));
	assert.ok(unsafeEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61])));
	assert.equal(unsafeEncoding(enc('a\ufffdb')), null);
});

const undoAll = (original: string, current: string) => {
	for (let h = computeHunks(original, current)[0]; h; h = computeHunks(original, current)[0]) { current = applyReject(current, h); }
	return current;
};

t('keep one edit: the other pending changes stay and their Undo works', () => {
	const original = 'a\nb\nc\nd\ne\nf\n';
	const agent = 'a\nB\nB2\nc\nd\ne\nF\n'; // changed b, added B2, changed f
	const both = 'a\nB\nB2\nc\nD1\nD2\ne\nF\n'; // the inline edit replaced d
	const kept = foldEdit(original, agent, both);
	assert.equal(kept, 'a\nb\nc\nD1\nD2\ne\nf\n');
	assert.deepEqual(computeHunks(kept, both).map(h => h.id), computeHunks(original, agent).map(h => h.id));
	assert.equal(undoAll(kept, both), kept);
	// next to a pending change, on both sides of it
	assert.equal(foldEdit(original, agent, 'A\nB\nB2\nC\nd\ne\nF\n'), 'A\nb\nC\nd\ne\nf\n');
	// nothing else pending: everything is kept
	assert.equal(foldEdit(original, original, both), both);
});

t('keep one edit: on top of another pending change it stays pending with it', () => {
	const original = 'a\nb\nc\n';
	const agent = 'a\nB1\nB2\nB3\nc\n';
	const both = 'a\nB1\nX\nB3\nc\nnew\n';
	assert.equal(foldEdit(original, agent, both), 'a\nb\nc\nnew\n');
	assert.equal(undoAll(foldEdit(original, agent, both), both), 'a\nb\nc\nnew\n');
});

t('keep one edit: random edits keep each side whole', () => {
	let seed = 7;
	const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
	for (let round = 0; round < 3000; round++) {
		const lines = Array.from({ length: 12 }, () => 'abcde'[rnd(5)] + (rnd(3) ? rnd(30) : ''));
		// every line belongs to nobody, the agent or the inline edit, never to two of them
		const agentOut: string[] = [];
		const bothOut: string[] = [];
		const inlineOut: string[] = [];
		for (const l of lines) {
			const who = rnd(4);
			const next = rnd(3) ? Array.from({ length: rnd(3) + 1 }, (_, i) => `n${round}-${rnd(1000)}-${i}`) : [];
			agentOut.push(...(who === 1 ? next : [l]));
			inlineOut.push(...(who === 2 ? next : [l]));
			bothOut.push(...(who === 1 || who === 2 ? next : [l]));
		}
		const [original, agent, both] = [lines, agentOut, bothOut].map(x => x.join('\n'));
		const kept = foldEdit(original, agent, both);
		// whatever was folded, undoing the rest gives the kept text, and no line the inline edit left alone changed
		assert.equal(undoAll(kept, both), kept);
		const allowed = new Set([...lines, ...inlineOut]);
		assert.ok(kept.split('\n').every(l => l === '' || allowed.has(l)), 'an agent line was kept');
	}
});

t('review: refuses only what Undo would damage', () => {
	const latin1 = new Uint8Array(Buffer.from('håll', 'latin1'));
	const utf = new Uint8Array(Buffer.from('håll', 'utf8'));
	assert.ok(unsafeToReview(latin1, 'h\ufffdll', undefined));
	assert.ok(unsafeToReview(latin1, 'håll', 'utf8'));
	assert.equal(unsafeToReview(latin1, 'håll', 'windows1252'), null); // open in the right encoding, saved in it too
	assert.ok(unsafeToReview(latin1, 'h\ufffdll', 'windows1252')); // but the caller read it as UTF-8
	assert.equal(unsafeToReview(utf, 'håll', undefined, 'hall'), null);
	assert.ok(unsafeToReview(utf, 'håll', undefined, 'h\ufffdll')); // was Latin-1 and is UTF-8 now
	assert.equal(unsafeToReview(new Uint8Array(Buffer.from('a\ufffdb', 'utf8')), 'a\ufffdb', undefined, 'a\ufffd'), null); // the character really is in the file
});

const bytes = (s: string, enc: BufferEncoding = 'utf8') => new Uint8Array(Buffer.from(s, enc));
const same = (a: Uint8Array, b: Uint8Array) => assert.equal(Buffer.from(a).toString('hex'), Buffer.from(b).toString('hex'));

t('snapshot: a deleted file comes back byte for byte', () => {
	for (const text of ['a\r\nb\r\n', '\ufeffusing System;\r\nå\r\n', 'a\nb\r\nc\rd', '', '\ufeff', 'no newline']) {
		const b = bytes(text);
		same(bytesFor(norm(stripBom(text)), snapshotOf(b, undefined)), b);
	}
	const latin1 = bytes('h\xe5ll\r\n', 'latin1');
	same(bytesFor('håll\n', snapshotOf(latin1, { text: 'håll\r\n', dirty: false, encoding: 'windows1252' })), latin1);
	assert.equal(snapshotOf(latin1, undefined), undefined);
	same(bytesFor('a\nb', undefined), bytes('a\nb'));
});

t('snapshot: text that differs from the bytes keeps their endings and BOM', () => {
	const was = snapshotOf(bytes('\ufeffa\r\nB\r\nc\r\n'), undefined);
	same(bytesFor('a\nb\nc\n', was), bytes('\ufeffa\r\nb\r\nc\r\n'));
});

t('checkpoint bytes: exact when the file is untouched, else the captured text with its BOM', () => {
	const file = bytes('\ufeffa\r\nb\n');
	same(bytesBehind('a\r\nb\r\n', file, { text: 'a\r\nb\r\n', dirty: false, encoding: 'utf8bom' }), file);
	same(bytesBehind('\ufeffa\r\nb\n', bytes('\ufeffa\r\nCHANGED\n'), undefined), bytes('\ufeffa\r\nb\n'));
	same(bytesBehind('\ufeffa\r\n', bytes('no bom any more'), undefined), bytes('\ufeffa\r\n'));
	same(bytesBehind('a\r\nunsaved\r\n', file, { text: 'a\r\nunsaved\r\n', dirty: true, encoding: 'utf8bom' }), bytes('\ufeffa\r\nunsaved\r\n'));
	same(bytesBehind('a\r\n', undefined, undefined), bytes('a\r\n'));
	assert.ok(says(file, 'a\nb\n'));
	assert.ok(!says(bytes('h\xe5ll', 'latin1'), 'håll'));
	const recs: CheckpointRecord[] = [{ id: 'c1', files: { x: 'h1' } }, { id: 'c2', files: { x: 'h2', y: 'h3' }, raw: { x: 'r2', y: 'r3' } }];
	assert.equal(rawHashOf(recs, 'c1', 'x'), undefined); // the content comes from c1, so its bytes must too
	assert.equal(rawHashOf(recs, 'c1', 'y'), 'r3');
	assert.equal(rawHashOf(recs, 'c2', 'x'), 'r2');
	assert.equal(rawHashOf(recs, 'nope', 'x'), undefined);
});

console.log(`${n} tests passed`);
