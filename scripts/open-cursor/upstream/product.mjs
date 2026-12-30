// Merges product.json by key: what OpenCursor changed, added or removed stays that way, everything else follows
// VS Code, in VS Code's order. Usage: product.mjs <old upstream> <ours> <new upstream>   (git revisions)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const [base, ours, theirs] = process.argv.slice(2, 5).map(rev => JSON.parse(execFileSync('git', ['show', `${rev}:product.json`], { encoding: 'utf8' })));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const out = {};
for (const [key, value] of Object.entries(theirs)) {
	if (key in base && !(key in ours)) { continue; }
	out[key] = key in ours && !same(ours[key], base[key]) ? ours[key] : value;
}
for (const [key, value] of Object.entries(ours)) {
	if (!(key in theirs) && !same(value, base[key])) { out[key] = value; }
}
fs.writeFileSync('product.json', JSON.stringify(out, undefined, '\t') + '\n');
