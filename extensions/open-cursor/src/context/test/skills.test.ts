import { assert, done, test } from '../../agent/test/harness';
import { listForPrompt } from '../../agent/prompts';
import { parseFrontmatter } from '../frontmatter';

test('descriptions that wrap or use a YAML block are read whole', () => {
	const description = (yaml: string) => parseFrontmatter(`---\nname: x\n${yaml}\nlicense: MIT\n---\nbody`).fm;
	assert.strictEqual(description('description: >\n  Makes charts.\n\n  Use for data.').description, 'Makes charts. Use for data.');
	assert.strictEqual(description('description: |-\n  One\n  two').description, 'One two');
	assert.strictEqual(description('description: Makes charts\n  from tables').description, 'Makes charts from tables');
	assert.strictEqual(description('description: "Plain"').description, 'Plain');
	assert.strictEqual(description('description: >\n  a').raw.license, 'MIT');
});

test('lists in frontmatter still work', () => {
	const { fm } = parseFrontmatter('---\nglobs:\n  - "*.ts"\n  - src/**\ndescription: d\n---\n');
	assert.deepStrictEqual(fm.globs, ['*.ts', 'src/**']);
	assert.strictEqual(fm.description, 'd');
});

test('many skills share the space, rules keep their text', () => {
	const skills = Array.from({ length: 120 }, (_, i) => ({ name: `s${i}`, description: 'x'.repeat(900), skill: true }));
	const rule = { name: 'r', description: 'y'.repeat(600) };
	const big = listForPrompt([rule, ...skills], 200_000);
	assert.strictEqual(big[0].description.length, 600);
	assert.ok(big.slice(1).reduce((n, s) => n + s.description.length, 0) <= 12_000);
	assert.ok(big[1].description.endsWith('…'));
	assert.ok(listForPrompt(skills, 8_000).every(s => s.description === ''));
	assert.strictEqual(listForPrompt(skills.slice(0, 2), 200_000)[0].description.length, 400);
});

void done('skills');
