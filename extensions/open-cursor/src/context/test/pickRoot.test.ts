import { assert, done, test } from '../../agent/test/harness';
import { pickRoot, splitRoot } from '../pickRoot';

const has = (set: string[]) => (root: string, rel: string) => set.includes(`${root}:${rel}`);

test('first root wins when it has the path or none do', () => {
	assert.equal(pickRoot('a.txt', ['/r0', '/r1'], has(['/r0:a.txt', '/r1:a.txt'])).index, 0);
	assert.equal(pickRoot('new.txt', ['/r0', '/r1'], has([])).index, 0);
	assert.equal(pickRoot('a.txt', ['/r0'], has([])).index, 0);
});

test('a single other root that has it is used', () => {
	const r = pickRoot('src/a.ts', ['/r0', '/r1', '/r2'], has(['/r2:src/a.ts']));
	assert.equal(r.index, 2);
	assert.equal(r.ambiguous, undefined);
});

test('several other roots are ambiguous', () => {
	const r = pickRoot('a.ts', ['/r0', '/r1', '/r2'], has(['/r1:a.ts', '/r2:a.ts']));
	assert.deepEqual(r.ambiguous, [1, 2]);
});

test('display paths lose the folder name only when several folders are open', () => {
	const two = [{ name: 'web', path: '/w/web' }, { name: 'api', path: '/w/api' }];
	assert.deepEqual(splitRoot('api/src/a.ts', two), { index: 1, rel: 'src/a.ts' });
	assert.deepEqual(splitRoot('./web/a.ts', two), { index: 0, rel: 'a.ts' });
	assert.deepEqual(splitRoot('src/a.ts', two), { rel: 'src/a.ts' });
	assert.deepEqual(splitRoot('api', two), { rel: 'api' });
	assert.deepEqual(splitRoot('web/a.ts', [two[0]]), { rel: 'web/a.ts' }, 'one folder: web/ is a directory in it');
});

test('absolute paths find their root, the innermost one first', () => {
	const nested = [{ name: 'mono', path: '/w/mono' }, { name: 'ui', path: '/w/mono/packages/ui' }];
	assert.deepEqual(splitRoot('/w/mono/packages/ui/src/a.ts', nested), { index: 1, rel: 'src/a.ts' });
	assert.deepEqual(splitRoot('/w/monolith/a.ts', nested), { rel: '/w/monolith/a.ts' });
	const win = [{ name: 'App', path: '/c:/Work/App' }];
	assert.deepEqual(splitRoot('C:\\work\\app\\Src\\a.ts', win), { index: 0, rel: 'Src/a.ts' });
});

void done('pickRoot');
