/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Fitting a request into the model's context window, and saying what fills it when it cannot. Pure.
 *--------------------------------------------------------------------------------------------*/

import type { LLMMessage, ToolSchema } from '../providers/types';
import { CHARS_PER_TOKEN, estimateMessagesTokens, estimateTextTokens, estimateToolsTokens } from './tokens';

/** Below this an answer is too short to be worth asking for. */
export const MIN_OUTPUT = 512;
const MAX_TOOL_RESULT_CHARS = 40_000;

/** The sizes a provider names when it refuses a request for its length. */
export interface StatedLimits {
	window?: number;
	prompt?: number;
	/** The server only knows that the prompt is no smaller than `prompt`. */
	atLeast?: boolean;
}

const WINDOW: readonly RegExp[] = [
	/maximum (?:context|prompt|sequence) length (?:is|of) (?:only )?(\d[\d,]*)/i,
	/context length (?:is|of) (?:only )?(\d[\d,]*)/i,
	/(\d[\d,]*) maximum context/i,
	/context (?:window|size|limit) (?:(?:is|of) (?:only )?|\()(\d[\d,]*)/i,
	/\bn_ctx(?:_slot)?\s*[=:]\s*(\d+)/i,
	/(?:tokens|\d) > (\d[\d,]*)/i,
	/tokens allowed \((\d[\d,]*)\)/i,
	/\blimit (?:of |is )?(\d[\d,]*)/i,
];

const PROMPT: readonly RegExp[] = [
	/prompt contains (?:at least )?(\d[\d,]*)/i,
	/(\d[\d,]*) in the messages(?:, (\d[\d,]*) in the functions)?/i,
	/(\d[\d,]*) \+ \d[\d,]* > \d/,
	/prompt is too long: (\d[\d,]*)/i,
	/request (?:has|contains) (\d[\d,]*) (?:input )?tokens/i,
	/request \((\d[\d,]*) tokens\)/i,
	/input token count \((\d[\d,]*)\)/i,
	/resulted in (\d[\d,]*) tokens/i,
	/(\d[\d,]*) of text input(?:, (\d[\d,]*) of tool input)?/i,
];

function firstNumber(patterns: readonly RegExp[], text: string): number | undefined {
	for (const re of patterns) {
		const m = re.exec(text);
		if (m) { return m.slice(1).reduce((n, g) => n + (g ? Number(g.replace(/,/g, '')) : 0), 0); }
	}
	return undefined;
}

export function statedLimits(message: string): StatedLimits {
	const window = firstNumber(WINDOW, message);
	const prompt = firstNumber(PROMPT, message);
	return {
		...(window !== undefined && window >= 1024 ? { window } : {}),
		...(prompt ? { prompt } : {}),
		...(prompt && /contains at least/i.test(message) ? { atLeast: true } : {}),
	};
}

/** Tokens to ask for: what the model can write, within what the prompt leaves of the window. */
export function outputLimit(wanted: number, window: number, prompt: number): number {
	// the estimate runs high, so a share of the window is asked for even when it says none is left
	return Math.min(wanted, Math.max(1024, Math.floor(window / 8), window - prompt));
}

/** The next output limit to try after a context error; undefined when no answer worth having would fit. */
export function smallerOutput(asked: number, said: StatedLimits): number | undefined {
	if (said.window && said.prompt && !said.atLeast) {
		const room = said.window - said.prompt - 64;
		return room >= MIN_OUTPUT && asked > MIN_OUTPUT ? Math.max(MIN_OUTPUT, Math.min(room, Math.floor(asked * 0.9))) : undefined;
	}
	return asked > MIN_OUTPUT ? Math.max(MIN_OUTPUT, Math.min(Math.floor(asked / 2), 8192)) : undefined;
}

/** One tool result may take a fifth of the window, so a small model is not filled by two of them. */
export function toolResultChars(window: number): number {
	return Math.min(MAX_TOOL_RESULT_CHARS, Math.max(4000, Math.floor(window * 0.2 * CHARS_PER_TOKEN)));
}

export interface Overflow {
	/** What the server said, for when the sizes do not explain it. */
	message: string;
	window: number;
	/** Prompt size: the server's own count, or our estimate. */
	prompt: number;
	system: string;
	tools: readonly ToolSchema[];
	messages: readonly LLMMessage[];
	/** The user runs this server, so its context length can be raised. */
	ownServer: boolean;
}

/** Plain words for a request that does not fit however short the answer: what fills it, and what to do about it. */
export function describeOverflow(o: Overflow): string {
	const mcp = o.tools.filter(t => t.name.startsWith('mcp_'));
	const rules = /\n# Project rules\n([\s\S]*?)(?=\n# Other available rules\n|$)/.exec(o.system)?.[1] ?? '';
	let attached = 0;
	for (const m of o.messages) {
		for (const c of m.content) {
			if (c.type === 'text' && m.role === 'user') { attached += estimateTextTokens(/<attached_context>[\s\S]*<\/attached_context>/.exec(c.text)?.[0] ?? ''); }
		}
	}
	const own = estimateTextTokens(o.system) - estimateTextTokens(rules) + estimateToolsTokens(o.tools.filter(t => !t.name.startsWith('mcp_')));
	const parts = [
		{ n: mcp.length ? estimateToolsTokens(mcp) : 0, what: `${mcp.length} MCP ${mcp.length === 1 ? 'tool' : 'tools'}`, fix: 'turn off MCP servers you do not need in Settings > Tools and MCP' },
		{ n: estimateTextTokens(rules), what: 'your rules', fix: 'shorten your rules' },
		{ n: attached, what: 'attached files', fix: 'attach fewer files' },
		{ n: Math.max(0, estimateMessagesTokens(o.messages) - attached), what: o.messages.length > 1 ? 'the conversation so far' : 'your message', fix: o.messages.length > 1 ? 'start a new chat' : 'send a shorter message' },
		{ n: own, what: "OpenCursor's own instructions and tools", fix: '' },
	];
	const total = parts.reduce((n, p) => n + p.n, 0);
	const big = parts.filter(p => p.n >= total * 0.15).sort((a, b) => b.n - a.n).slice(0, 3);
	const say = (n: number): string => n.toLocaleString('en-US');
	const list = (items: string[], word: string): string => items.length > 1 ? `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}` : items.join('');
	const fixes = [...big.map(p => p.fix).filter(Boolean), o.ownServer ? 'load the model with a larger context length' : 'pick a model with a larger context window'];
	const advice = list(fixes, 'or');
	return [
		'This request is too long for the model.',
		o.prompt + MIN_OUTPUT > o.window ? `The model takes ${say(o.window)} tokens at once, and this request needs about ${say(o.prompt)} before the answer.` : `The server said: ${o.message.replace(/[.\s]+$/, '')}.`,
		`Most of it is ${list(big.map(p => `${p.what} (about ${say(p.n)} tokens)`), 'and')}.`,
		`To make it fit, ${advice}.`,
	].join(' ');
}
