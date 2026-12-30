/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Command lines that different shells read differently, so no check can vouch for them. Pure.
 *--------------------------------------------------------------------------------------------*/

/** What makes this command line impossible to read with certainty, or undefined. */
export function unreadable(cmd: string, platform: string = process.platform): string | undefined {
	// typed into a terminal these are keys: Ctrl-U clears the line and leaves only what follows it
	if (/[\x00-\x08\x0b-\x1f\x7f\u0085\u2028\u2029]/.test(cmd)) { return 'control characters'; }
	// a quote in a comment hides the next line from a check that does not know the comment ended
	if (/(?:^|[\s;&|])#[^\n]*['"\\][^\n]*\n/.test(cmd)) { return 'a comment with quotes in it'; }
	if (platform !== 'win32') { return undefined; }
	// The shell may be PowerShell, cmd or Git Bash. PowerShell takes curly quotes for quotes, a backslash escapes a
	// quote only in Git Bash, and a caret only in cmd.
	if (/[\u2018-\u201e]/.test(cmd)) { return 'curly quotes'; }
	if (/\\['"]/.test(cmd)) { return 'a backslash before a quote'; }
	const outside = cmd.replace(/"[^"]*"/g, '""');
	if (/\^"/.test(outside) || /\^[A-Za-z'\-\/\\&|<>(]/.test(outside.replace(/'[^']*'/g, "''"))) { return 'a caret escape'; }
	if (/(?:^|\s)--%|<#|@['"]/.test(cmd)) { return 'PowerShell syntax that hides text from the check'; }
	return undefined;
}
