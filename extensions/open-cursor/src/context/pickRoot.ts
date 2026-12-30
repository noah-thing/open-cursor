/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Roots and relative paths in multi root workspaces. No vscode import.
 *--------------------------------------------------------------------------------------------*/

/** Picks the root for a relative path that does not start with a folder name: the first, unless only later ones have it. */
export function pickRoot(rel: string, roots: readonly string[], has: (root: string, rel: string) => boolean): { index: number; ambiguous?: number[] } {
	if (roots.length < 2 || has(roots[0], rel)) { return { index: 0 }; }
	const hits = roots.map((r, i) => (i > 0 && has(r, rel) ? i : -1)).filter(i => i > 0);
	if (hits.length === 1) { return { index: hits[0] }; }
	return hits.length > 1 ? { index: hits[0], ambiguous: hits } : { index: 0 };
}

/**
 * Finds the root a path belongs to and the path inside it. Takes absolute paths and the paths shown to the user and
 * the model, which start with the folder name when several folders are open. `index` is undefined when neither says.
 */
export function splitRoot(p: string, roots: readonly { name: string; path: string }[]): { index?: number; rel: string } {
	const posix = p.replace(/\\/g, '/');
	// a file URI path has a slash before the drive letter, a typed path does not; Windows ignores case in both
	const noSlash = (s: string): string => s.replace(/^\/(?=[a-z]:)/i, '');
	const key = (s: string): string => /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
	const full = noSlash(posix);
	const hits = roots.map((r, index) => ({ index, base: noSlash(r.path).replace(/\/$/, '') + '/' }))
		.filter(r => key(full).startsWith(key(r.base)))
		.sort((a, b) => b.base.length - a.base.length);
	if (hits.length) { return { index: hits[0].index, rel: full.slice(hits[0].base.length) }; }
	const rel = posix.replace(/^\.\//, '');
	const index = roots.length > 1 ? roots.findIndex(r => rel.startsWith(r.name + '/')) : -1;
	return index === -1 ? { rel } : { index, rel: rel.slice(roots[index].name.length + 1) };
}
