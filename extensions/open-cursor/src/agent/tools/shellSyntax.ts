/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Per shell syntax for changing folder before a command and for starting one. No vscode import.
 *--------------------------------------------------------------------------------------------*/

export type ShellKind = 'powershell' | 'cmd' | 'posix' | 'wsl';

export function shellKind(shellPath: string | undefined, platform: string = process.platform): ShellKind {
	const base = (shellPath ?? '').split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '') ?? '';
	if (base === 'powershell' || base === 'pwsh') { return 'powershell'; }
	if (base === 'cmd') { return 'cmd'; }
	// bash running inside WSL cannot cd to C:\x; Git Bash (also bash.exe) can
	if (platform === 'win32' && (base === 'wsl' || (base === 'bash' && /[\\/]system32[\\/]/i.test(shellPath ?? '')))) { return 'wsl'; }
	if (base) { return 'posix'; }
	return platform === 'win32' ? 'powershell' : 'posix';
}

/** One line that moves to `cwd` and then runs `command`, valid in the given shell. */
export function cdLine(kind: ShellKind, cwd: string, command: string): string {
	// PowerShell also reads the typographic quotes (O’Neil) as quote characters; doubled, each stays literal
	if (kind === 'powershell') { return `Set-Location -LiteralPath '${cwd.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}' -ErrorAction Stop; ${command}`; }
	if (kind === 'wsl') { return `cd "$(wslpath -a '${cwd.replace(/'/g, `'\\''`)}')" && ${command}`; }
	if (kind === 'cmd') { return `cd /d "${cwd}" && ${command}`; }
	return `cd '${cwd.replace(/'/g, `'\\''`)}' && ${command}`;
}

/** Arguments that make a Windows shell run one command and exit. `verbatim` ones must not be quoted again by node. */
export function windowsShellArgs(shellPath: string, command: string): { args: string[]; verbatim: boolean } {
	switch (shellKind(shellPath, 'win32')) {
		// Windows ships with scripts turned off for PowerShell, which also stops npm and npx (npm.ps1);
		// RemoteSigned allows local ones, for this process only
		case 'powershell': return { args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command', command], verbatim: false };
		case 'cmd': return { args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
		case 'wsl': return { args: /wsl(\.exe)?$/i.test(shellPath) ? ['-e', 'bash', '-l', '-c', command] : ['-l', '-c', command], verbatim: false };
		default: return { args: ['-l', '-c', command], verbatim: false };
	}
}
