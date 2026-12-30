/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  The native agent loop: stream a model turn, run its tool calls, feed the results back, repeat.
 *--------------------------------------------------------------------------------------------*/

import type { ChatRequest, LLMContent, LLMMessage, ModelInfo, StreamEvent } from '../providers/types';
import { QUOTA_RE, isMalformedCall } from '../providers/http';
import { ProviderError } from '../providers/types';
import type { IProviderRegistry, Services } from '../services';
import type { ChatMode, ToolPart } from '../shared/protocol';
import { needsApproval, suggestAllowPrefix, type ApprovalPolicy } from './approval';
import { describeOverflow, outputLimit, smallerOutput, statedLimits, toolResultChars } from './contextLimit';
import { mergeUserEntry, transcriptMessages, withholdDeclined, type TranscriptEntry } from './history';
import { BLOCK_FROM, RepeatGuard, mayRepeat } from './repeats';
import { Reply } from './reply';
import {
	appendUserContent, applySummary, capText, chooseSplit, dropOrphanToolResults, estimateMessagesTokens, estimateRequestTokens, pruneOldToolResults, renderForSummary,
} from './tokens';
import {
	DEBUG_MARKER, cleanupReminder, formatTodoState, openTodos, toolBlockedReason, turnEndReminders, type MarkerHit,
} from './modes';
import type { ToolContext, ToolDef, ToolResult } from './tools/types';
import type { ToolSet } from './tools';
import type { ApiEffort } from './effort';

export interface LoopSettings {
	readonly maxIterations: number;
	readonly thinking: boolean;
	readonly effort?: ApiEffort;
	getPolicy(): ApprovalPolicy;
	addSessionAllow(prefix: string): void;
}

export interface LoopHooks {
	onText(delta: string): void;
	onThinking(delta: string): void;
	/** Thinking block is finished (first text or tool call after it). */
	onThinkingDone(): void;
	/** Insert or replace a tool row (matched by id). */
	onToolPart(part: ToolPart): void;
	requestApproval(part: ToolPart): Promise<'run' | 'skip' | 'allowAlways'>;
	onUsage(u: { inputTokens: number; outputTokens: number }): void;
	onContextUsage(used: number, limit: number): void;
	/** The transcript changed and should be persisted. */
	onTranscript(): void;
	onError(message: string, action?: 'openSettings' | 'retry'): void;
}

export interface LoopParams {
	readonly services: Services;
	readonly chatId: string;
	readonly mode: ChatMode;
	readonly model: ModelInfo;
	readonly system: string;
	/** Includes the new user message as its last entry. Mutated: assistant and tool result messages are appended. */
	readonly transcript: TranscriptEntry[];
	readonly turn: string;
	readonly tools: ToolSet;
	readonly toolCtx: Omit<ToolContext, 'signal' | 'onProgress' | 'mode' | 'services' | 'chatId'>;
	readonly settings: LoopSettings;
	readonly hooks: LoopHooks;
	readonly signal: AbortSignal;
}

export type StopReason = 'done' | 'aborted' | 'error' | 'max_iterations';

const UI_OUTPUT_CHARS = 8000;
const COMPACT_THRESHOLD = 0.85;
const MAX_CONTEXT_RETRIES = 6;
const MAX_MALFORMED_RETRIES = 2;
/** Replies in a row whose tool call was cut off by the output limit before the turn gives up. */
const MAX_CUT_OFF = 4;

const MALFORMED_NOTE = 'Your last tool call was not well formed, so it could not be read and did not run. Send it again as one complete call with valid arguments.';

const SUMMARY_SYSTEM = 'You compress a coding assistant conversation so work can continue after older messages are dropped. Write a dense, factual summary in markdown with these sections: Goal (the user\'s original request and any later changes, near verbatim), Done (files changed with what changed, commands run and their outcomes), Findings (facts about the codebase that matter: paths, function names, conventions, errors seen), State (what is in progress, open problems, next step). Keep exact paths, identifiers, commands and error messages. No preamble.';

export function toolPartBase(call: { id: string; name: string }, tool: ToolDef | undefined, args: Record<string, unknown>, status: ToolPart['status']): ToolPart {
	return { type: 'tool', id: call.id, name: call.name, args, status, title: tool ? safeTitle(tool, args, status) : call.name };
}

function safeTitle(tool: ToolDef, args: Record<string, unknown>, status: ToolPart['status'], result?: ToolResult): string {
	try {
		return tool.title(args, status, result);
	} catch {
		return tool.schema.name;
	}
}

function asArgs(input: unknown): Record<string, unknown> | undefined {
	if (input && typeof input === 'object' && !Array.isArray(input)) { return input as Record<string, unknown>; }
	if (typeof input === 'string') {
		try {
			const p: unknown = JSON.parse(input);
			return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : undefined;
		} catch { return undefined; }
	}
	return input === undefined || input === null ? {} : undefined;
}

/** Best effort parse of a partially streamed JSON object so the UI can show the target path early. */
export function parsePartialJson(text: string): Record<string, unknown> | undefined {
	const t = text.trim();
	if (!t.startsWith('{')) { return undefined; }
	for (const closer of ['', '}', '"}', '"]}', '}}']) {
		try {
			const v: unknown = JSON.parse(t + closer);
			if (v && typeof v === 'object') { return v as Record<string, unknown>; }
		} catch { /* try next */ }
	}
	return undefined;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		if (signal.aborted) { resolve(); return; }
		const t = setTimeout(done, ms);
		function done(): void { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
		signal.addEventListener('abort', done, { once: true });
	});
}

async function collectText(registry: IProviderRegistry, req: ChatRequest): Promise<string> {
	let out = '';
	for await (const ev of registry.stream(req)) {
		if (ev.type === 'text') { out += ev.text; }
		if (ev.type === 'done' && (ev.stopReason === 'error' || ev.stopReason === 'refusal')) { throw new Error('summary request failed'); }
	}
	return out.trim();
}

/** Summarise `older` with the model. Falls back to a mechanical note if the call fails. */
export async function summarizeMessages(registry: IProviderRegistry, model: ModelInfo, older: LLMMessage[], signal: AbortSignal): Promise<string> {
	try {
		const text = await collectText(registry, {
			model, system: SUMMARY_SYSTEM, signal, thinking: false, maxTokens: Math.min(3000, model.maxOutputTokens || 3000),
			messages: [{ role: 'user', content: [{ type: 'text', text: `Conversation to compress:\n\n${renderForSummary(older, Math.max(16_000, Math.min(120_000, Math.floor((model.contextWindow || 128000) * 0.5 * 3))))}` }] }],
		});
		if (text) { return text; }
	} catch {
		if (signal.aborted) { throw new Error('aborted'); }
	}
	const firstUser = older.find(m => m.role === 'user')?.content.find(c => c.type === 'text');
	return `(Automatic summary unavailable; older messages were dropped.)\nOriginal request: ${firstUser && firstUser.type === 'text' ? capText(firstUser.text, 3000) : 'unknown'}`;
}

/**
 * Compacts the transcript in place: summarises everything before the split point and keeps the recent
 * turns verbatim. Returns false when nothing could be compacted.
 */
export async function compactTranscript(registry: IProviderRegistry, model: ModelInfo, transcript: TranscriptEntry[], signal: AbortSignal, keepTurns = 3): Promise<boolean> {
	const messages = transcriptMessages(transcript);
	const split = chooseSplit(messages, keepTurns);
	if (split === undefined) { return false; }
	const older = messages.slice(0, split);
	const summary = await summarizeMessages(registry, model, older, signal);
	if (signal.aborted) { return false; }
	const keptEntries = transcript.slice(split);
	const merged = applySummary(summary, keptEntries.map(e => e.msg));
	const mergesIntoFirst = keptEntries[0]?.msg.role === 'user';
	const next: TranscriptEntry[] = merged.map((msg, i) => ({
		msg,
		turn: mergesIntoFirst ? keptEntries[i].turn : i === 0 ? 'summary' : keptEntries[i - 1].turn,
	}));
	transcript.splice(0, transcript.length, ...next);
	return true;
}

/** Errors that will not fix themselves in a few seconds: a local server that is off, or a quota that is spent. */
export function isRetryable(e: unknown): boolean {
	if (!(e instanceof ProviderError)) { return true; }
	if (e.kind === 'network' && isLocalRefused(e)) { return false; }
	if (e.kind === 'rate' && QUOTA_RE.test(e.message)) { return false; }
	return true;
}

function isLocalRefused(e: ProviderError): boolean {
	return /ECONNREFUSED/i.test(e.message) && (e.provider === 'ollama' || e.provider === 'lmstudio' || /localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0/i.test(e.message));
}

export function describeError(e: unknown, provider: string): { message: string; action?: 'openSettings' | 'retry'; kind: string } {
	if (e instanceof ProviderError) {
		switch (e.kind) {
			case 'auth': {
				const said = (e.message || 'Authentication failed').replace(/[.\s]+$/, '');
				return { kind: 'auth', message: /no api key/i.test(said) ? `${said}. Add one in Settings, or pick a subscription you are signed in to from the model menu.` : `${said}. The ${e.provider} key was refused; check it in Settings.`, action: 'openSettings' };
			}
			case 'rate': return { kind: 'rate', message: `Rate limited by ${e.provider}: ${e.message}`, action: 'retry' };
			case 'context': return { kind: 'context', message: `The conversation is too long for this model: ${e.message}`, action: 'retry' };
			case 'network':
				if (isLocalRefused(e)) {
					const hint = e.provider === 'ollama' ? 'Is Ollama running?' : e.provider === 'lmstudio' ? "Is LM Studio's local server started?" : 'Is the server running?';
					return { kind: 'network', message: `${e.message}. ${hint}`, action: 'retry' };
				}
				return { kind: 'network', message: `Network error talking to ${e.provider}: ${e.message}`, action: 'retry' };
			default: return { kind: 'other', message: e.message || `Request to ${e.provider} failed`, action: 'retry' };
		}
	}
	const m = e instanceof Error ? e.message : String(e);
	return { kind: 'other', message: m || `Request to ${provider} failed`, action: 'retry' };
}

/** What happened this turn, for the checks that decide whether the turn may end. */
export interface TurnTracking {
	readonly edited: Set<string>;
	/** Debug: marker lines per file before this turn first touched it. */
	readonly baseline: Map<string, number>;
	lintsRun: boolean;
	todoWritten: boolean;
	readonly sent: Set<string>;
	cleanupAttempts: number;
}

export const MAX_CLEANUP_REMINDERS = 3;

interface PendingCall { id: string; name: string; argsText: string; input?: unknown; finished: boolean; shown: boolean }

/** True for a call the output limit cut short: its arguments do not parse, or it is the last one and never got any. */
function isCutOff(c: PendingCall, last: boolean, tool: ToolDef | undefined): boolean {
	const args = asArgs(c.input);
	if (!args) { return true; }
	const required = tool?.schema.parameters.required;
	return last && !Object.keys(args).length && Array.isArray(required) && required.length > 0;
}

export async function runAgentLoop(p: LoopParams): Promise<StopReason> {
	const { services, model, hooks, signal, transcript, settings } = p;
	const registry = services.registry;
	// the server's own number replaces this one when it refuses a request for its length
	let limit = model.contextWindow > 0 ? model.contextWindow : 128000;
	const wanted = Math.min(model.maxOutputTokens || 8192, 32000);
	const repeats = new RepeatGuard();
	let continuations = 0;
	let cutOffs = 0;
	let forcedCompaction = false;
	// set after a request was refused over its max_tokens: later ones ask for no more than this
	let affordCap = Infinity;
	let affordRetried = false;
	// the same for a full window, until the conversation gets shorter
	let roomCap = Infinity;
	let iterations = 0;

	const push = (msg: LLMMessage): void => {
		if (msg.role === 'user') { mergeUserEntry(transcript, p.turn, msg.content); return; }
		transcript.push({ turn: p.turn, msg });
	};

	// a summary that could not be made is retried only once the conversation has grown, not on every step
	let compactFailedAt = -1;
	const fixedSize = estimateRequestTokens(p.system, [], p.tools.schemas);
	const promptSize = (): number => fixedSize + estimateMessagesTokens(transcriptMessages(transcript));
	/** Makes the conversation smaller when it needs to be. Returns true when it did. */
	const manageContext = async (force: boolean): Promise<boolean> => {
		const before = promptSize();
		let est = before;
		hooks.onContextUsage(est, limit);
		// the answer needs room too: providers count input plus max_tokens against the window
		const reserve = Math.min(wanted, limit * 0.25);
		const fits = (): boolean => est + reserve <= limit * COMPACT_THRESHOLD;
		if (!force && (fits() || (compactFailedAt >= 0 && transcript.length < compactFailedAt + 4))) { return false; }
		const prune = (keepRecent: number, maxChars: number): void => {
			pruneOldToolResults(transcriptMessages(transcript), keepRecent, maxChars).forEach((m, i) => { transcript[i] = { ...transcript[i], msg: m }; });
			est = promptSize();
		};
		prune(8, 800);
		let summarized = false;
		const keepTurns = force ? 1 : 3;
		if ((force || !fits()) && chooseSplit(transcriptMessages(transcript), keepTurns) !== undefined) {
			const id = `summarize_${Date.now()}`;
			hooks.onToolPart({ type: 'tool', id, name: 'summarize', status: 'running', title: 'Summarizing earlier context' });
			try {
				summarized = await compactTranscript(registry, { ...model, contextWindow: limit }, transcript, signal, keepTurns);
			} catch { summarized = false; }
			compactFailedAt = summarized ? -1 : transcript.length;
			hooks.onToolPart({ type: 'tool', id, name: 'summarize', status: summarized ? 'done' : 'cancelled', title: summarized ? 'Summarized earlier context' : 'Could not summarize context' });
			est = promptSize();
		}
		// A small window can be full after a few steps of one turn, before there is anything to summarize:
		// shorten the newer tool results too, the last ones only when nothing else makes room.
		const full = (): boolean => est + Math.max(1024, limit / 8) > limit;
		if (full() || (force && !summarized)) { prune(2, 2000); }
		if (full()) { prune(0, toolResultChars(limit)); }
		if (full()) { prune(0, 2000); }
		if (est >= before) { return false; }
		if (!force) { roomCap = Infinity; }
		// the results of earlier calls may be gone, so asking again is fair
		repeats.reset();
		hooks.onTranscript();
		hooks.onContextUsage(est, limit);
		return true;
	};

	const tracking: TurnTracking = { edited: new Set(), baseline: new Map(), lintsRun: false, todoWritten: false, sent: new Set(), cleanupAttempts: 0 };

	// A todo list left open (typically by a Plan turn the user just pressed Build on) is handed to the model with the message.
	if (p.mode !== 'ask') {
		const todos = p.toolCtx.getTodos();
		if (openTodos(todos).length) { push({ role: 'user', content: [{ type: 'text', text: formatTodoState(todos, p.mode) }] }); }
	}

	// Small local reasoning models sometimes spend the whole budget thinking and never answer.
	// When that happens the turn is retried once with thinking off.
	let thinkingOff = false;

	while (true) {
		if (signal.aborted) { return 'aborted'; }
		if (settings.maxIterations > 0 && iterations >= settings.maxIterations) {
			hooks.onError(`Stopped after ${settings.maxIterations} steps. Send a message such as "continue" to keep going, or raise openCursor.agent.maxIterations.`);
			return 'max_iterations';
		}
		iterations++;
		await manageContext(false);
		if (signal.aborted) { return 'aborted'; }

		// retry the model call only while nothing has been emitted yet
		const calls = new Map<string, PendingCall>();
		let reply = new Reply();
		let stopReason: Extract<StreamEvent, { type: 'done' }>['stopReason'] | undefined;
		let emitted = false;
		let thinkingOpen = false;
		let attempt = 0;
		let contextRetries = 0;
		let malformed = 0;
		let remind = false;
		let maxTokens = wanted;
		let failure: unknown;
		const cancelRows = (): void => {
			for (const c of calls.values()) { hooks.onToolPart({ type: 'tool', id: c.id, name: c.name, status: 'cancelled', title: c.name }); }
		};

		for (;;) {
			calls.clear(); reply = new Reply(); stopReason = undefined; failure = undefined;
			maxTokens = outputLimit(Math.min(wanted, affordCap, roomCap), limit, promptSize());
			const messages = dropOrphanToolResults(transcriptMessages(transcript));
			if (remind) { appendUserContent(messages, [{ type: 'text', text: MALFORMED_NOTE }]); }
			const req: ChatRequest = {
				model, system: p.system, messages, tools: p.tools.schemas.length ? p.tools.schemas : undefined,
				maxTokens, thinking: !thinkingOff && settings.thinking && model.supportsThinking, effort: settings.effort, signal,
			};
			try {
				for await (const ev of registry.stream(req)) {
					if (signal.aborted) { break; }
					switch (ev.type) {
						case 'thinking':
							emitted = true; thinkingOpen = true; reply.addThinking(ev.text); hooks.onThinking(ev.text); break;
						case 'thinking_signature': reply.addSignature(ev.signature); break;
						case 'text':
							emitted = true;
							if (thinkingOpen) { thinkingOpen = false; hooks.onThinkingDone(); }
							reply.addText(ev.text); hooks.onText(ev.text); break;
						case 'tool_call_start': {
							emitted = true;
							if (thinkingOpen) { thinkingOpen = false; hooks.onThinkingDone(); }
							calls.set(ev.id, { id: ev.id, name: ev.name, argsText: '', finished: false, shown: false });
							reply.addCall(ev.id);
							hooks.onToolPart(toolPartBase({ id: ev.id, name: ev.name }, p.tools.byName.get(ev.name), {}, 'streaming'));
							break;
						}
						case 'tool_call_delta': {
							const c = calls.get(ev.id);
							if (c) {
								c.argsText += ev.argsDelta;
								if (!c.shown && c.argsText.length < 6000) {
									const partial = parsePartialJson(c.argsText);
									if (partial && Object.keys(partial).length) {
										c.shown = true;
										hooks.onToolPart(toolPartBase(c, p.tools.byName.get(c.name), partial, 'streaming'));
									}
								}
							}
							break;
						}
						case 'tool_call': {
							emitted = true;
							const c = calls.get(ev.id) ?? { id: ev.id, name: ev.name, argsText: '', finished: false, shown: false };
							c.name = ev.name || c.name; c.input = ev.input; c.finished = true;
							calls.set(ev.id, c);
							reply.addCall(ev.id);
							break;
						}
						case 'usage': hooks.onUsage({ inputTokens: ev.inputTokens, outputTokens: ev.outputTokens }); break;
						case 'done': stopReason = ev.stopReason; break;
					}
				}
			} catch (e) {
				failure = e;
			}
			if (thinkingOpen) { thinkingOpen = false; hooks.onThinkingDone(); }
			if (signal.aborted) { break; }
			if (!failure) { break; }

			const info = describeError(failure, model.provider);
			const answered = !!reply.text || calls.size > 0;
			// checked first: the message quotes the broken call, which can say anything
			if (isMalformedCall(failure) && malformed < MAX_MALFORMED_RETRIES) {
				malformed++;
				cancelRows();
				// what the user already read stays in the history, so the model goes on from it instead of saying it again
				remind = !reply.text.trim();
				if (!remind) {
					push({ role: 'assistant', content: [{ type: 'text', text: reply.text }] });
					push({ role: 'user', content: [{ type: 'text', text: MALFORMED_NOTE }] });
					hooks.onTranscript();
				}
				emitted = false;
				continue;
			}
			if (info.kind === 'context' && !isMalformedCall(failure) && !answered && contextRetries < MAX_CONTEXT_RETRIES) {
				contextRetries++;
				const said = statedLimits(info.message);
				if (said.window) { limit = Math.min(limit, said.window); }
				const size = said.prompt && !said.atLeast ? said.prompt : Math.max(promptSize(), said.prompt ?? 0);
				// A shorter answer costs nothing, so the history is cut only when that would leave too little of
				// an answer, or when the server gave no number and a shorter answer did not help.
				if (!forcedCompaction && (limit - size < Math.min(wanted, limit / 8) || (!said.window && contextRetries > 1))) {
					forcedCompaction = true;
					if (await manageContext(true)) { continue; }
					if (signal.aborted) { break; }
				}
				const less = smallerOutput(maxTokens, said);
				if (less !== undefined) { roomCap = less; continue; }
			}
			// OpenRouter refuses a request when the balance cannot cover the full max_tokens, others when the model
			// writes less than that: ask for the number they name, once
			const afford = /can only afford ([\d,]+)/i.exec(info.message);
			const most = afford ?? /supports at most ([\d,]+) (?:completion|output) tokens|max_tokens: [\d,]+ > ([\d,]+)/i.exec(info.message);
			if (!emitted && most && !affordRetried) {
				const n = Math.floor(Number((most[1] ?? most[2]).replace(/,/g, '')) * (afford ? 0.95 : 1));
				if (n >= 256) { affordRetried = true; affordCap = n; continue; }
			}
			if (!emitted && attempt < 3 && (info.kind === 'rate' || info.kind === 'network') && isRetryable(failure)) {
				attempt++;
				await sleep(attempt * 2500, signal);
				if (signal.aborted) { break; }
				continue;
			}
			break;
		}

		const text = reply.text;
		if (signal.aborted) {
			// keep what the user saw as model history, without half finished tool calls
			if (text.trim()) { push({ role: 'assistant', content: [{ type: 'text', text }] }); }
			cancelRows();
			hooks.onTranscript();
			return 'aborted';
		}
		if (failure) {
			// drop calls from the failed turn; keep any text the user already saw out of the model history
			const info = describeError(failure, model.provider);
			cancelRows();
			if (text.trim()) { push({ role: 'assistant', content: [{ type: 'text', text }] }); hooks.onTranscript(); }
			if (isMalformedCall(failure)) {
				hooks.onError(`The model wrote a malformed tool call ${malformed + 1} times in a row, so the turn stopped. Try again, or pick another model. Details: ${capText(info.message, 300)}`, 'retry');
			} else if (info.kind === 'context' && !text && !calls.size) {
				const said = statedLimits(info.message);
				hooks.onError(describeOverflow({
					message: (failure as Error).message, window: limit, prompt: said.prompt && !said.atLeast ? said.prompt : Math.max(promptSize(), said.prompt ?? 0),
					system: p.system, tools: p.tools.schemas, messages: transcriptMessages(transcript), ownServer: ['custom', 'lmstudio', 'ollama'].includes(model.provider),
				}), 'retry');
			} else {
				hooks.onError(info.message, info.action);
			}
			return 'error';
		}
		if (stopReason === 'refusal') {
			cancelRows();
			withholdDeclined(transcript, p.turn);
			hooks.onTranscript();
			hooks.onError('The model declined to answer this message. Rephrase it, or switch to another model and try again.', 'retry');
			return 'error';
		}

		// the call the output limit interrupted may never have been closed: it counts, so the model hears about it
		const hitLimit = stopReason === 'max_tokens';
		if (hitLimit) {
			for (const c of calls.values()) { if (!c.finished) { c.input = c.argsText; c.finished = true; } }
		}
		const finished = [...calls.values()].filter(c => c.finished);
		const cutOff = new Set(hitLimit ? finished.filter((c, i) => isCutOff(c, i === finished.length - 1, p.tools.byName.get(c.name))) : []);
		for (const c of calls.values()) {
			if (!c.finished) { hooks.onToolPart({ type: 'tool', id: c.id, name: c.name, status: 'cancelled', title: c.name }); }
		}
		const content = reply.content(new Map(finished.map(c => [c.id, { type: 'tool_use', id: c.id, name: c.name, input: asArgs(c.input) ?? {} }])));

		if (!text.trim() && !finished.length) {
			if (reply.hasThinking && !thinkingOff && stopReason !== 'error') {
				thinkingOff = true;
				continue;
			}
			hooks.onError(stopReason === 'error' ? 'The model stream ended with an error.'
				: hitLimit ? `The model used all ${maxTokens.toLocaleString('en-US')} tokens it had for this answer before it wrote any of it. Start a new chat, or pick a model with a larger context window.`
				: 'The model returned an empty response.', 'retry');
			return 'error';
		}
		push({ role: 'assistant', content });
		hooks.onTranscript();
		// the connection closed mid answer: keep what arrived, and say so instead of passing it off as finished
		if (stopReason === 'error' && !finished.length) {
			hooks.onError('The connection to the model ended before the answer finished.', 'retry');
			return 'error';
		}

		if (!finished.length) {
			if (stopReason === 'max_tokens' && continuations < 2) {
				continuations++;
				push({ role: 'user', content: [{ type: 'text', text: 'Your previous response was cut off by the output limit. Continue exactly where you left off.' }] });
				hooks.onTranscript();
				continue;
			}
			const reminder = await endOfTurnReminder(p, tracking, text);
			if (reminder) {
				push({ role: 'user', content: [{ type: 'text', text: reminder }] });
				hooks.onTranscript();
				continue;
			}
			return 'done';
		}

		// consecutive readonly calls run in parallel, mutating ones one at a time
		const results = new Map<string, LLMContent>();
		const runCall = async (c: PendingCall): Promise<void> => {
			results.set(c.id, cutOff.has(c) ? cutOffResult(p, c, maxTokens) : await executeToolCall(p, c, repeats, tracking, toolResultChars(limit)));
		};
		let i = 0;
		while (i < finished.length) {
			if (signal.aborted) { break; }
			const tool = p.tools.byName.get(finished[i].name);
			if (tool?.readOnly) {
				const group: PendingCall[] = [];
				while (i < finished.length && p.tools.byName.get(finished[i].name)?.readOnly) { group.push(finished[i++]); }
				await Promise.all(group.map(runCall));
			} else {
				await runCall(finished[i++]);
			}
		}
		// every tool_use needs a result, even when we were stopped
		const blocks: LLMContent[] = finished.map(c => results.get(c.id) ?? { type: 'tool_result', toolUseId: c.id, content: 'Cancelled by the user before it ran.', isError: true });
		for (const c of finished) {
			if (!results.has(c.id)) {
				hooks.onToolPart({ ...toolPartBase(c, p.tools.byName.get(c.name), asArgs(c.input) ?? {}, 'cancelled'), title: `Cancelled ${c.name}` });
			}
		}
		push({ role: 'user', content: blocks });
		hooks.onTranscript();
		if (signal.aborted) { return 'aborted'; }
		if (repeats.stuck) {
			hooks.onError(`The model kept sending the same ${repeats.stuck} call, so the turn was stopped. Tell it what to do differently, or pick another model.`);
			return 'error';
		}
		cutOffs = cutOff.size ? cutOffs + 1 : 0;
		if (cutOffs >= MAX_CUT_OFF) {
			hooks.onError(`The model ran out of room in the middle of a tool call ${cutOffs} times in a row. It can write ${maxTokens.toLocaleString('en-US')} tokens per answer here. Ask for a smaller step, or pick another model.`);
			return 'error';
		}
	}
}

function failCall(p: LoopParams, c: PendingCall, message: string, title = `${c.name} failed`): LLMContent {
	p.hooks.onToolPart({ type: 'tool', id: c.id, name: c.name, args: asArgs(c.input) ?? {}, status: 'error', title, output: message });
	return { type: 'tool_result', toolUseId: c.id, content: message, isError: true };
}

function cutOffResult(p: LoopParams, c: PendingCall, maxTokens: number): LLMContent {
	return failCall(p, c, `Your answer was cut off at ${maxTokens} tokens, so this call arrived incomplete and did not run. Do not send it again as it was. Work in smaller pieces: for a long file, write the first part with write_file and add the rest with several edit_file calls.`, `${c.name} was cut off`);
}

async function executeToolCall(p: LoopParams, c: PendingCall, repeats: RepeatGuard, tracking: TurnTracking, maxChars: number): Promise<LLMContent> {
	const { hooks, signal } = p;
	const tool = p.tools.byName.get(c.name);
	const args = asArgs(c.input);
	const fail = (message: string, title?: string): LLMContent => failCall(p, c, message, title);
	const times = repeats.add(c.name, args ?? c.input);
	if (times >= BLOCK_FROM && !mayRepeat(c.name, args)) {
		return fail(`You have now made this exact call ${times} times in a row, so it was not run again. Use the result you already have, or make a different call: another command, path, pattern or line range.`, `Skipped a repeated ${c.name} call`);
	}
	if (!tool) {
		const available = [...p.tools.byName.keys()].join(', ');
		return fail(`Unknown tool "${c.name}" in ${p.mode} mode. Available tools: ${available}.`, `Unknown tool ${c.name}`);
	}
	if (!args) { return fail(`Arguments for ${c.name} must be a JSON object.`); }
	// the tool set already leaves write tools out of Plan and Ask; this is the second lock
	const blocked = toolBlockedReason(p.mode, { name: c.name, readOnly: tool.readOnly }, args);
	if (blocked) { return fail(blocked, `${c.name} blocked in ${p.mode} mode`); }

	let part: ToolPart = toolPartBase(c, tool, args, 'running');
	const isCommand = c.name === 'run_terminal_cmd';
	const policy = p.settings.getPolicy();
	const command = isCommand && typeof args.command === 'string' ? args.command : undefined;
	// MCP tools and fetch_url reach outside the editor, and a URL can carry data out: ask unless the user chose Full access
	const mcpAsk = (c.name.startsWith('mcp_') || c.name === 'fetch_url') && policy.autoRun !== 'always';
	const agentSaysAsk = typeof args.requires_approval === 'boolean' ? args.requires_approval : undefined;
	if ((command !== undefined && needsApproval(command, policy, agentSaysAsk)) || mcpAsk) {
		part = {
			...toolPartBase(c, tool, args, 'awaiting-approval'),
			command: command !== undefined ? { text: command, cwd: typeof args.cwd === 'string' ? args.cwd : undefined, background: args.is_background === true } : undefined,
			title: command !== undefined ? tool.title(args, 'awaiting-approval') : `Allow ${tool.title(args, 'running')}?`,
		};
		hooks.onToolPart(part);
		const abortWait = new Promise<'skip'>(res => { if (signal.aborted) { res('skip'); } else { signal.addEventListener('abort', () => res('skip'), { once: true }); } });
		const decision = await Promise.race([hooks.requestApproval(part), abortWait]).catch((): 'skip' => 'skip');
		if (signal.aborted) {
			hooks.onToolPart({ ...part, status: 'cancelled', title: safeTitle(tool, args, 'rejected') });
			return { type: 'tool_result', toolUseId: c.id, content: 'Cancelled by the user.', isError: true };
		}
		if (decision === 'skip') {
			hooks.onToolPart({ ...part, status: 'rejected', title: safeTitle(tool, args, 'rejected') });
			return { type: 'tool_result', toolUseId: c.id, content: 'The user declined to run this. Do not retry the same action; ask what they would prefer or take a different approach.', isError: true };
		}
		if (decision === 'allowAlways' && command !== undefined) { p.settings.addSessionAllow(suggestAllowPrefix(command)); }
		part = { ...part, status: 'running', title: tool.title(args, 'running') };
	}
	hooks.onToolPart(part);

	const started = Date.now();
	let lastProgress = 0;
	const ctx: ToolContext = {
		...toolContext(p),
		onProgress: (output: string) => {
			const now = Date.now();
			if (now - lastProgress > 100) { lastProgress = now; hooks.onToolPart({ ...part, output }); }
		},
	};
	const editedPath = (c.name === 'edit_file' || c.name === 'write_file') && typeof args.path === 'string' ? args.path : undefined;
	if (p.mode === 'debug' && editedPath !== undefined && !tracking.baseline.has(editedPath)) {
		tracking.baseline.set(editedPath, (await markerHits(p, editedPath)).length);
	}
	let res: ToolResult;
	try {
		res = await tool.run(args, ctx);
	} catch (e) {
		res = { content: `Tool ${c.name} threw: ${e instanceof Error ? e.message : String(e)}`, isError: true };
	}
	const durationMs = Date.now() - started;
	if (!res.isError) {
		if (editedPath !== undefined) { tracking.edited.add(editedPath); }
		if (c.name === 'read_lints') { tracking.lintsRun = true; }
		if (c.name === 'todo_write') { tracking.todoWritten = true; }
	}
	if (signal.aborted && res.isError) {
		hooks.onToolPart({ ...part, status: 'cancelled', title: safeTitle(tool, args, 'cancelled', res), output: capText(res.output ?? res.content, UI_OUTPUT_CHARS), durationMs });
		return { type: 'tool_result', toolUseId: c.id, content: res.content, isError: true };
	}
	const status: ToolPart['status'] = res.isError ? 'error' : 'done';
	let content = capText(res.content, maxChars);
	let images = res.images;
	if (images?.length && !p.model.supportsImages) {
		content += '\n[Image omitted: the current model cannot view images.]';
		images = undefined;
	}
	// nudge the model out of loops
	if (times >= 3 && !c.name.startsWith('todo')) {
		content += `\n[Note: you have made this exact call ${times} times in a row. Change your approach.]`;
	}
	hooks.onToolPart({
		...part, status, title: safeTitle(tool, args, status, res), durationMs,
		output: capText(res.output ?? res.content, UI_OUTPUT_CHARS), edit: res.edit,
	});
	return { type: 'tool_result', toolUseId: c.id, content, isError: res.isError || undefined, images };
}

function toolContext(p: LoopParams): ToolContext {
	return { ...p.toolCtx, services: p.services, chatId: p.chatId, mode: p.mode, signal: p.signal };
}

/** Lines holding the Debug marker in one file, found with the grep tool (so the loop needs no file system of its own). */
async function markerHits(p: LoopParams, path: string): Promise<MarkerHit[]> {
	const grep = p.tools.byName.get('grep');
	if (!grep) { return []; }
	try {
		const r = await grep.run({ pattern: DEBUG_MARKER, path, output_mode: 'content' }, toolContext(p));
		if (r.isError) { return []; }
		const hits: MarkerHit[] = [];
		for (const line of r.content.split('\n')) {
			const m = /^(.+?):(\d+):/.exec(line);
			if (m) { hits.push({ path: m[1], line: Number(m[2]) }); }
		}
		return hits;
	} catch {
		return [];
	}
}

/**
 * Called when the model wants to end the turn. Returns a message that sends it back to work, or
 * undefined when the turn may end. Debug cannot end while marker lines it added are still there
 * (up to MAX_CLEANUP_REMINDERS times, then the user is told); other modes get their one-time reminders.
 */
async function endOfTurnReminder(p: LoopParams, t: TurnTracking, finalText: string): Promise<string | undefined> {
	if (p.signal.aborted) { return undefined; }
	if (p.mode === 'debug' && t.edited.size > 0) {
		const left: MarkerHit[] = [];
		for (const path of t.edited) {
			const hits = await markerHits(p, path);
			if (hits.length > (t.baseline.get(path) ?? 0)) { left.push(...hits.map(h => ({ path, line: h.line }))); }
		}
		if (left.length) {
			if (t.cleanupAttempts >= MAX_CLEANUP_REMINDERS) {
				p.hooks.onError(`Debug instrumentation (${DEBUG_MARKER}) is still in ${[...new Set(left.map(h => h.path))].join(', ')}. Search for ${DEBUG_MARKER} and remove those lines.`);
				return undefined;
			}
			t.cleanupAttempts++;
			return cleanupReminder(left, t.cleanupAttempts);
		}
	}
	const reminders = turnEndReminders({
		mode: p.mode, toolNames: new Set(p.tools.byName.keys()), edited: t.edited, lintsRun: t.lintsRun, todoWritten: t.todoWritten,
		todos: p.toolCtx.getTodos(), finalText, sent: t.sent,
	});
	if (!reminders.length) { return undefined; }
	for (const r of reminders) { t.sent.add(r.key); }
	return reminders.map(r => r.text).join('\n\n');
}
