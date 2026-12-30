/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  How to install and sign in to each agent CLI. Shared by the settings page and the chat's
 *  start screen, which runs these commands in a terminal for the user.
 *--------------------------------------------------------------------------------------------*/

export interface CliHint {
	/** Shell command that installs the CLI (sh on macOS and Linux). */
	readonly install: string;
	/** The same for PowerShell on Windows, when it differs. */
	readonly installWindows?: string;
	/** One sentence telling the user how to sign in. */
	readonly login: string;
	/** Shell command that starts the sign-in flow. */
	readonly loginCommand: string;
}

/** npm when Node.js is there, Homebrew otherwise, and a clear line instead of an error when neither is. */
function viaNpmOrBrew(pkg: string, formula: string, label: string): string {
	return `if command -v npm >/dev/null 2>&1; then npm install -g ${pkg}; elif command -v brew >/dev/null 2>&1; then brew install ${formula}; else echo "${label} installs with Node.js (nodejs.org) or Homebrew (brew.sh). Install one of them, then press Install again."; fi`;
}

function viaNpm(pkg: string, label: string): string {
	return `if (Get-Command npm -ErrorAction SilentlyContinue) { npm.cmd install -g ${pkg} } else { Write-Host "${label} installs with Node.js. Get it from nodejs.org, then press Install again." }`;
}

const OPENCODE_INSTALL = 'Open the Free models page and press Get Free Models. OpenCursor installs OpenCode for you.';

export const CLI_HINTS: Readonly<Record<string, CliHint>> = {
	'claude-code': { install: 'curl -fsSL https://claude.ai/install.sh | bash', installWindows: 'irm https://claude.ai/install.ps1 | iex', login: 'Run `claude` once in a terminal and sign in with your Claude account.', loginCommand: 'claude' },
	codex: { install: viaNpmOrBrew('@openai/codex', 'codex', 'Codex'), installWindows: viaNpm('@openai/codex', 'Codex'), login: 'Run `codex login` in a terminal and sign in with ChatGPT.', loginCommand: 'codex login' },
	grok: { install: 'curl -fsSL https://x.ai/cli/install.sh | bash', installWindows: 'irm https://x.ai/cli/install.ps1 | iex', login: 'Run `grok login` in a terminal and sign in with your Grok account.', loginCommand: 'grok login' },
	// Google replaced Gemini CLI with Antigravity; the id stays so saved chats and settings keep working
	'gemini-cli': { install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', installWindows: 'irm https://antigravity.google/cli/install.ps1 | iex', login: 'Run `agy login` in a terminal and sign in with Google.', loginCommand: 'agy login' },
	// OpenCursor installs it itself (chatController runs the Free models page), so there is no command to show
	opencode: { install: OPENCODE_INSTALL, installWindows: OPENCODE_INSTALL, login: 'The free models need no sign in. To use your own provider, run `opencode auth login` in a terminal.', loginCommand: 'opencode auth login' },
};

/** The install command for the system OpenCursor runs on: PowerShell on Windows, sh elsewhere. */
export function installCommand(hint: CliHint, platform: string = process.platform): string {
	return platform === 'win32' ? hint.installWindows ?? hint.install : hint.install;
}

/** `agy`, the CLI that took over from Gemini CLI. Both run under the `gemini-cli` agent id. */
export function isAntigravity(binary: string | undefined): boolean {
	return !!binary && /^agy(\.(exe|cmd|bat))?$/i.test(binary.split(/[\\/]/).pop() ?? '');
}

const GEMINI_CLI_LOGIN = 'Google replaced Gemini CLI with Antigravity for personal accounts. Gemini CLI still works with an API key: save one under Models > Google Gemini.';

/** `binary` is the CLI that was found, when there is one. */
export function cliHint(id: string, binary?: string): CliHint {
	if (id === 'gemini-cli' && binary && !isAntigravity(binary)) {
		return { ...CLI_HINTS[id], login: GEMINI_CLI_LOGIN, loginCommand: 'gemini' };
	}
	return CLI_HINTS[id] ?? { install: '', login: 'Sign in with this CLI in a terminal.', loginCommand: '' };
}
