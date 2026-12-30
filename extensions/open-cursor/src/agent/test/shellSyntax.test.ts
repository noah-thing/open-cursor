import { assert, done, test } from './harness';
import { OutputBuffer } from '../tools/outputBuffer';
import { cdLine, shellKind, windowsShellArgs } from '../tools/shellSyntax';

test('shell kind from path', () => {
	assert.equal(shellKind('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), 'powershell');
	assert.equal(shellKind('/usr/local/bin/pwsh'), 'powershell');
	assert.equal(shellKind('C:\\Windows\\System32\\cmd.exe'), 'cmd');
	assert.equal(shellKind('/bin/zsh'), 'posix');
	assert.equal(shellKind('C:\\Program Files\\Git\\bin\\bash.exe', 'win32'), 'posix');
	assert.equal(shellKind(undefined, 'win32'), 'powershell');
	assert.equal(shellKind(undefined, 'darwin'), 'posix');
});

test('cd line per shell', () => {
	assert.equal(cdLine('powershell', "D:\\it's $x", 'npm test'), "Set-Location -LiteralPath 'D:\\it''s $x' -ErrorAction Stop; npm test");
	assert.equal(cdLine('cmd', 'D:\\proj', 'dir'), 'cd /d "D:\\proj" && dir');
	assert.equal(cdLine('posix', "/a/it's", 'ls'), "cd '/a/it'\\''s' && ls");
});

test('WSL bash needs a translated folder, Git Bash does not', () => {
	assert.equal(shellKind('C:\\Windows\\System32\\wsl.exe', 'win32'), 'wsl');
	assert.equal(shellKind('C:\\Windows\\System32\\bash.exe', 'win32'), 'wsl');
	assert.equal(shellKind('C:\\Program Files\\Git\\bin\\bash.exe', 'win32'), 'posix');
	assert.equal(shellKind('/usr/bin/bash', 'linux'), 'posix');
	assert.equal(cdLine('wsl', "C:\\Users\\O'Neil", 'ls'), "cd \"$(wslpath -a 'C:\\Users\\O'\\''Neil')\" && ls");
});

test('PowerShell reads typographic quotes as quotes, so they are doubled', () => {
	assert.equal(cdLine('powershell', 'C:\\Users\\O\u2019Neil', 'dir'), "Set-Location -LiteralPath 'C:\\Users\\O\u2019\u2019Neil' -ErrorAction Stop; dir");
});

test('a Windows command without a terminal runs in the shell the model was told about', () => {
	const ps = windowsShellArgs('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'Get-ChildItem | Select-Object -First 3');
	assert.deepEqual(ps.args.slice(-2), ['-Command', 'Get-ChildItem | Select-Object -First 3']);
	assert.ok(ps.args.includes('-NonInteractive') && !ps.verbatim);
	assert.deepEqual(windowsShellArgs('C:\\Windows\\System32\\cmd.exe', 'dir "a b"'), { args: ['/d', '/s', '/c', '"dir "a b""'], verbatim: true });
	assert.deepEqual(windowsShellArgs('C:\\Program Files\\Git\\bin\\bash.exe', 'ls | head').args, ['-l', '-c', 'ls | head']);
	assert.deepEqual(windowsShellArgs('C:\\Windows\\System32\\wsl.exe', 'ls').args, ['-e', 'bash', '-l', '-c', 'ls']);
	assert.deepEqual(windowsShellArgs('C:\\Windows\\System32\\bash.exe', 'ls').args, ['-l', '-c', 'ls']);
	assert.equal(windowsShellArgs('powershell.exe', 'x').args.at(-1), 'x');
});

test('very noisy output stays bounded and updates the screen a few times a second', async () => {
	const seen: string[] = [];
	const b = new OutputBuffer(t => seen.push(t));
	const started = Date.now();
	for (let i = 0; i < 200_000; i++) { b.add(`\u001b[32mline ${i}\u001b[0m\n`); }
	assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
	assert.ok(seen.length <= 2 + (Date.now() - started) / 100, `${seen.length} updates`);
	await new Promise(r => setTimeout(r, 150));
	assert.match(seen.at(-1)!, /line 199999\s*$/, 'the last lines are shown without another chunk');
	b.add('end\n');
	const text = b.close();
	const updates = seen.length;
	b.add('late');
	await new Promise(r => setTimeout(r, 150));
	assert.equal(seen.length, updates);
	assert.ok(text.endsWith('line 199999\nend\n') && text.length <= 400_000);
	assert.match(text, /^line \d+\n/, 'does not start inside an escape sequence');
	assert.equal(b.close(), text);
});

void done('shellSyntax');
