/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Finds the ripgrep that ships with the editor. No vscode import.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface RgHost {
	readonly platform: string;
	readonly arch: string;
	readonly path: string | undefined;
}

function isFile(p: string): boolean {
	try { return fs.statSync(p).isFile(); } catch { return false; }
}

function subfolders(dir: string): string[] {
	try { return fs.readdirSync(dir); } catch { return []; }
}

/** The bundled binary, else the one on PATH, else undefined. */
export function locateRipgrep(appRoot: string, host: RgHost = { platform: process.platform, arch: process.arch, path: process.env.PATH }): string | undefined {
	const exe = host.platform === 'win32' ? 'rg.exe' : 'rg';
	const roots = ['node_modules.asar.unpacked', 'node_modules'].map(m => path.join(appRoot, m, '@vscode'));
	for (const root of roots) {
		const bin = path.join(root, 'ripgrep-universal', 'bin');
		const exact = path.join(bin, `${host.platform}-${host.arch}`, exe);
		if (isFile(exact)) { return exact; }
		// A packaged app ships one folder. Trust it even when its name is not what process.arch says.
		const shipped = subfolders(bin).filter(d => d.startsWith(host.platform + '-')).map(d => path.join(bin, d, exe)).filter(isFile);
		if (shipped.length === 1) { return shipped[0]; }
	}
	const old = roots.map(root => path.join(root, 'ripgrep', 'bin', exe)).find(isFile);
	if (old) { return old; }
	// Looked up here because Windows would also run an rg.exe that lies in the searched project.
	return (host.path ?? '').split(host.platform === 'win32' ? ';' : ':').filter(d => path.isAbsolute(d)).map(d => path.join(d, exe)).find(isFile);
}
