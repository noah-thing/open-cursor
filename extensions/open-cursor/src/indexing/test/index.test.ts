import assert from 'node:assert/strict';
import { chunkText } from '../chunker';
import { makeIgnore } from '../ignore';
import { VectorStore, normalize } from '../vectorStore';
import { keywordsOf, parseRgLine, rankHits } from '../keywords';
import { locateRipgrep } from '../rgPath';

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name); };

t('chunker: size, overlap, boundaries', () => {
	const lines: string[] = [];
	for (let f = 0; f < 6; f++) {
		for (let i = 0; i < 29; i++) { lines.push(`  line ${f}-${i}`); }
		lines.push('}', '');
	}
	const text = lines.join('\n');
	const chunks = chunkText(text);
	assert.ok(chunks.length >= 3);
	for (const c of chunks) { assert.ok(c.endLine - c.startLine <= 75); }
	for (let i = 1; i < chunks.length; i++) {
		assert.ok(chunks[i].startLine <= chunks[i - 1].endLine, 'overlap');
		assert.ok(chunks[i].startLine > chunks[i - 1].startLine, 'progress');
	}
	assert.equal(chunks[0].startLine, 0);
	assert.equal(chunks[chunks.length - 1].endLine, lines.length - 2); // trailing empty line is dropped
	assert.equal(chunkText('x'.repeat(5000)).length, 0);
	assert.equal(chunkText('').length, 0);
});

t('ignore: gitignore semantics', () => {
	const ig = makeIgnore('# c\nsecrets/\n*.log\n/build\n!keep.log\ndocs/*.md\n');
	assert.equal(ig('secrets/a.txt'), true);
	assert.equal(ig('src/secrets/a.txt'), true);
	assert.equal(ig('a/b/x.log'), true);
	assert.equal(ig('keep.log'), false);
	assert.equal(ig('build/out.js'), true);
	assert.equal(ig('src/build/out.js'), false);
	assert.equal(ig('docs/a.md'), true);
	assert.equal(ig('src/index.ts'), false);
});

t('vector store: top-k, filter, persistence', async () => {
	const s = new VectorStore();
	s.dim = 3;
	s.embedder = 'x/y';
	const v = (...a: number[]) => normalize(Float32Array.from(a));
	const pack = (...vs: Float32Array[]) => { const o = new Float32Array(vs.length * 3); vs.forEach((x, i) => o.set(x, i * 3)); return o; };
	s.set({ key: 'a', sig: '1', chunks: [{ startLine: 0, endLine: 9 }, { startLine: 5, endLine: 20 }], vectors: pack(v(1, 0, 0), v(0, 1, 0)) });
	s.set({ key: 'b', sig: '2', chunks: [{ startLine: 0, endLine: 3 }], vectors: pack(v(1, 1, 0)) });
	const hits = s.search(Float32Array.from([2, 0, 0]), 2);
	assert.equal(hits[0].key, 'a');
	assert.equal(hits[0].startLine, 0);
	assert.equal(hits[1].key, 'b');
	assert.equal(s.search(Float32Array.from([0, 1, 0]), 1, k => k === 'b')[0].key, 'b');
	assert.equal(s.chunkCount, 3);
});

t('keywords and ranking', () => {
	assert.deepEqual(keywordsOf('where is the handleUserLogin function?'), ['handleuserlogin']);
	const m = new Map([
		['one.ts', [{ line: 10, kws: new Set(['auth']) }, { line: 12, kws: new Set(['token']) }]],
		['two.ts', [{ line: 1, kws: new Set(['auth']) }]],
	]);
	const r = rankHits(m, 2, 5);
	assert.equal(r[0].file, 'one.ts');
	assert.equal(r[0].startLine, 7);
});

t('ripgrep output: Windows line endings and paths', () => {
	assert.deepEqual(parseRgLine('./src/a.ts:12:const x = 1;'), { file: './src/a.ts', line: 12, text: 'const x = 1;' });
	assert.deepEqual(parseRgLine('.\\src\\a.ts:3:a: b:4:c\r'), { file: '.\\src\\a.ts', line: 3, text: 'a: b:4:c' });
	assert.equal(parseRgLine('--'), undefined);
});

t('ripgrep path: packaged app, other arch, old package, PATH', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-rg-'));
	const add = (...p: string[]) => { const f = path.join(root, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
	const at = (app: string, platform: string, arch: string, p?: string) => locateRipgrep(path.join(root, app), { platform, arch, path: p });
	const unpacked = ['node_modules.asar.unpacked', '@vscode'];

	const win = add('win', ...unpacked, 'ripgrep-universal', 'bin', 'win32-x64', 'rg.exe');
	fs.mkdirSync(path.join(root, 'win', 'node_modules'), { recursive: true });
	assert.equal(at('win', 'win32', 'x64'), win);
	assert.equal(at('win', 'win32', 'arm64'), win);
	assert.equal(at('win', 'linux', 'x64'), undefined);

	const source = ['darwin-arm64', 'darwin-x64', 'linux-x64'].map(d => add('src', 'node_modules', '@vscode', 'ripgrep-universal', 'bin', d, 'rg'));
	assert.equal(at('src', 'darwin', 'x64'), source[1]);
	assert.equal(at('src', 'darwin', 'riscv64'), undefined); // two to choose from: no guess

	const old = add('old', ...unpacked, 'ripgrep', 'bin', 'rg');
	assert.equal(at('old', 'linux', 'x64'), old);

	const own = add('tools', 'rg');
	assert.equal(at('none', 'linux', 'x64', ['relative', path.join(root, 'nope'), path.join(root, 'tools')].join(':')), own);
	assert.equal(at('src', 'darwin', 'arm64', path.join(root, 'tools')), source[0]); // the bundled one first
	assert.equal(at('none', 'linux', 'x64', undefined), undefined);
	fs.rmSync(root, { recursive: true });
});

// VectorStore persistence (async) runs last.
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-idx-'));
	const s = new VectorStore();
	s.dim = 2; s.embedder = 'e';
	s.set({ key: 'f', sig: 's', chunks: [{ startLine: 1, endLine: 2 }], vectors: normalize(Float32Array.from([3, 4])) });
	assert.equal(s.changed, true);
	await s.save(dir);
	assert.equal(s.changed, false);
	s.delete('not there');
	assert.equal(s.changed, false);
	const r = new VectorStore();
	assert.equal(await r.load(dir), true);
	assert.equal(r.embedder, 'e');
	assert.ok(Math.abs(r.get('f')!.vectors[0] - 0.6) < 1e-6);
	assert.equal(r.changed, false);
	r.delete('f');
	assert.equal(r.changed, true);
	fs.writeFileSync(path.join(dir, 'file'), '');
	await assert.rejects(r.save(path.join(dir, 'file')));
	assert.equal(r.changed, true); // a failed save is tried again
	fs.rmSync(dir, { recursive: true });
	console.log('ok vector store save/load');
	console.log(`${n + 1} tests passed`);
})();
