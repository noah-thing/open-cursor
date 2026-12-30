import { describeOverflow, outputLimit, smallerOutput, statedLimits, toolResultChars } from '../contextLimit';
import type { ToolSchema } from '../../providers/types';
import { isLimitError } from '../handoff';
import { assert, done, test } from './harness';

test('limits are read from the messages servers really send', () => {
	const cases: [string, ReturnType<typeof statedLimits>][] = [
		["400: This model's maximum context length is 32768 tokens. However, you requested 8192 output tokens and your prompt contains at least 24577 input tokens, for a total of at least 32769 tokens. Please reduce the length of the input prompt or the number of requested output tokens.", { window: 32768, prompt: 24577, atLeast: true }],
		["400: This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (4000 in the messages, 904 in the functions, and 4096 in the completion). Please reduce the length of the messages, functions, or completion.", { window: 8192, prompt: 4904 }],
		["400: 'max_tokens' or 'max_completion_tokens' is too large: 8192. This model's maximum context length is 32768 tokens and your request has 30000 input tokens (8192 > 32768 - 30000).", { window: 32768, prompt: 30000 }],
		['400: request (5000 tokens) exceeds the available context size (4096 tokens), try increasing it', { window: 4096, prompt: 5000 }],
		['400: prompt is too long: 210000 tokens > 200000 maximum', { window: 200000, prompt: 210000 }],
		['400: input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again', { window: 200000, prompt: 188240 }],
		['400: The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', { window: 1048576, prompt: 1200000 }],
		['400: Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length', { window: 32768, prompt: 40000 }],
		['However, the model is loaded with context length of only 4096 tokens, which is not enough.', { window: 4096 }],
		["400: This endpoint's maximum context length is 32,768 tokens. However, you requested about 40000 tokens (30000 of text input, 2000 of tool input, 8000 in the output).", { window: 32768, prompt: 32000 }],
		['413: Request too large for model `x` on tokens per minute (TPM): Limit 6000, Requested 9000', { window: 6000 }],
		["400: This model's maximum prompt length is 131072 but the request contains 200000 tokens.", { window: 131072, prompt: 200000 }],
		['400: Please reduce the length of the messages or completion.', {}],
	];
	for (const [text, want] of cases) { assert.deepStrictEqual(statedLimits(text), want, text); }
});

test('the output limit stays inside the window and never drops to nothing', () => {
	assert.strictEqual(outputLimit(8192, 128000, 5000), 8192);
	assert.strictEqual(outputLimit(32000, 32768, 20000), 12768);
	assert.strictEqual(outputLimit(8192, 32768, 32000), 4096);
	assert.strictEqual(outputLimit(8192, 4096, 9000), 1024);
	assert.strictEqual(outputLimit(400, 32768, 1000), 400);
});

test('after a context error the output limit shrinks to a floor, then gives up', () => {
	assert.strictEqual(smallerOutput(8192, { window: 32768, prompt: 24577, atLeast: true }), 4096);
	assert.strictEqual(smallerOutput(32000, {}), 8192);
	assert.strictEqual(smallerOutput(700, {}), 512);
	assert.strictEqual(smallerOutput(512, {}), undefined);
	// an exact count leaves nothing to guess
	assert.strictEqual(smallerOutput(8192, { window: 32768, prompt: 30000 }), 2704);
	assert.strictEqual(smallerOutput(8192, { window: 32768, prompt: 32700 }), undefined);
	assert.strictEqual(smallerOutput(512, { window: 32768, prompt: 30000 }), undefined);
});

test('tool results are capped by the window', () => {
	assert.strictEqual(toolResultChars(200000), 40000);
	assert.strictEqual(toolResultChars(32768), 19660);
	assert.strictEqual(toolResultChars(4096), 4000);
});

test('an overflow names what fills the request', () => {
	const schema = (name: string, chars: number): ToolSchema => ({ name, description: 'x'.repeat(chars), parameters: {} });
	const base = {
		message: '400: too long', window: 32768, prompt: 41000, ownServer: false,
		system: 'core\n\n# Project rules\n' + 'r'.repeat(30000) + '\n\n# Other available rules\n- a: b',
		tools: [schema('read_file', 300), ...Array.from({ length: 40 }, (_, i) => schema(`mcp_x_${i}`, 1500))],
		messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
	};
	const m = describeOverflow(base);
	assert.match(m, /takes 32,768 tokens at once, and this request needs about 41,000/);
	assert.match(m, /Most of it is 40 MCP tools \(about [\d,]+ tokens\) and your rules \(about 10,\d+ tokens\)\./);
	assert.match(m, /turn off MCP servers.*, shorten your rules or pick a model with a larger context window\.$/);
	assert.ok(!/attached|your message/.test(m));
	assert.ok(!isLimitError(m), 'this is not a spent quota');
	const files = describeOverflow({ ...base, system: 'core', tools: [], ownServer: true, messages: [{ role: 'user', content: [{ type: 'text', text: `<attached_context>\n${'f'.repeat(90000)}\n</attached_context>\n\n<user_query>\nwhy\n</user_query>` }] }] });
	assert.match(files, /Most of it is attached files \(about 30,\d+ tokens\)\. To make it fit, attach fewer files or load the model with a larger context length\.$/);
	// sizes that do not explain the refusal: pass on what the server said
	assert.match(describeOverflow({ ...base, prompt: 9000 }), /The server said: 400: too long\./);
});

void done('contextLimit');
