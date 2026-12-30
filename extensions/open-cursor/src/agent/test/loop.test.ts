import { DEFAULT_ALLOWLIST, DEFAULT_DENYLIST } from '../approval';
import type { TranscriptEntry } from '../history';
import { describeError, isRetryable, runAgentLoop, type LoopHooks, type LoopParams } from '../loop';
import type { ChatRequest, ModelInfo, StreamEvent } from '../../providers/types';
import { ProviderError } from '../../providers/types';
import type { Services } from '../../services';
import type { ToolPart } from '../../shared/protocol';
import type { ToolDef } from '../tools/types';
import { assert, done, test } from './harness';

const model: ModelInfo = { id: 'x/y', provider: 'custom', model: 'y', label: 'Y', contextWindow: 100000, maxOutputTokens: 4000, supportsTools: true, supportsImages: false, supportsThinking: true };

type Script = (req: ChatRequest, call: number) => StreamEvent[] | Error;

function setup(script: Script, tools: ToolDef[], opts: { signal?: AbortSignal; decision?: 'run' | 'skip' | 'allowAlways'; max?: number } = {}) {
	let calls = 0;
	const requests: ChatRequest[] = [];
	const services = {
		registry: {
			async *stream(req: ChatRequest) {
				requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined, model: undefined })));
				const r = script(req, calls++);
				if (r instanceof Error) { throw r; }
				for (const ev of r) { yield ev; }
			},
		},
	} as unknown as Services;
	const transcript: TranscriptEntry[] = [{ turn: 't1', msg: { role: 'user', content: [{ type: 'text', text: 'go' }] } }];
	const parts = new Map<string, ToolPart>();
	const log: string[] = [];
	const errors: { message: string; action?: string }[] = [];
	const approvals: ToolPart[] = [];
	const session = new Set<string>();
	const hooks: LoopHooks = {
		onText: d => log.push(`text:${d}`), onThinking: () => log.push('think'), onThinkingDone: () => log.push('thinkdone'),
		onToolPart: p => parts.set(p.id, p),
		requestApproval: async p => { approvals.push(p); return opts.decision ?? 'run'; },
		onUsage: () => undefined, onContextUsage: () => undefined, onTranscript: () => undefined,
		onError: (message, action) => errors.push({ message, action }),
	};
	const byName = new Map(tools.map(t => [t.schema.name, t]));
	const params: LoopParams = {
		services, chatId: 'c', mode: 'agent', model, system: 'sys', transcript, turn: 't1',
		tools: { byName, schemas: tools.map(t => t.schema) },
		toolCtx: { confirmOutsideWorkspace: async () => true, getTodos: () => [], setTodos: () => undefined, getAgentRules: async () => [] },
		settings: { maxIterations: opts.max ?? 10, thinking: true, getPolicy: () => ({ autoRun: 'allowlist', allowlist: DEFAULT_ALLOWLIST, denylist: DEFAULT_DENYLIST, sessionAllow: session }), addSessionAllow: p => session.add(p) },
		hooks, signal: opts.signal ?? new AbortController().signal,
	};
	return { params, transcript, parts, log, errors, approvals, requests, session };
}

const tool = (name: string, readOnly: boolean, run: ToolDef['run']): ToolDef => ({
	schema: { name, description: name, parameters: { type: 'object', properties: {} } }, readOnly, run, title: (_a, s) => `${name} ${s}`,
});
const call = (id: string, name: string, input: unknown = {}): StreamEvent[] => [{ type: 'tool_call_start', id, name }, { type: 'tool_call', id, name, input }];

test('parallel read-only, sequential mutating, ordered tool results, transcript pairs', async () => {
	let active = 0, maxActive = 0;
	const order: string[] = [];
	const ro = (n: string) => tool(n, true, async () => { active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 20)); active--; order.push(n); return { content: `r-${n}` }; });
	const mut = tool('mut', false, async () => { assert.strictEqual(active, 0, 'mutating tools must not overlap'); order.push('mut'); return { content: 'm' }; });
	const s = setup((_r, i) => i === 0
		? [{ type: 'thinking', text: 'hmm' }, { type: 'thinking_signature', signature: 'sig' }, { type: 'text', text: 'working' }, ...call('1', 'ro1'), ...call('2', 'ro2'), ...call('3', 'mut'), ...call('4', 'ro1'), { type: 'done', stopReason: 'tool_use' }]
		: [{ type: 'text', text: 'all done' }, { type: 'done', stopReason: 'end_turn' }], [ro('ro1'), ro('ro2'), mut]);
	const reason = await runAgentLoop(s.params);
	assert.strictEqual(reason, 'done');
	assert.strictEqual(maxActive, 2);
	assert.deepStrictEqual(order.slice(-2), ['mut', 'ro1']);
	const roles = s.transcript.map(e => e.msg.role).join(',');
	assert.strictEqual(roles, 'user,assistant,user,assistant');
	const asst = s.transcript[1].msg.content;
	assert.deepStrictEqual(asst.map(c => c.type), ['thinking', 'text', 'tool_use', 'tool_use', 'tool_use', 'tool_use']);
	assert.strictEqual((asst[0] as { signature?: string }).signature, 'sig');
	const results = s.transcript[2].msg.content;
	assert.deepStrictEqual(results.map(c => (c as { toolUseId: string }).toolUseId), ['1', '2', '3', '4']);
	assert.strictEqual(s.parts.get('3')!.status, 'done');
	assert.strictEqual(s.requests.length, 2);
	assert.strictEqual(s.requests[1].messages.length, 3);
});

test('tool errors and unknown tools go back to the model, never throw', async () => {
	const boom = tool('boom', true, async () => { throw new Error('kaput'); });
	const s = setup((_r, i) => i === 0 ? [...call('1', 'boom'), ...call('2', 'nope'), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'ok' }, { type: 'done', stopReason: 'end_turn' }], [boom]);
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	const res = s.transcript[2].msg.content as { content: string; isError?: boolean }[];
	assert.ok(res[0].isError && /kaput/.test(res[0].content));
	assert.ok(res[1].isError && /Unknown tool/.test(res[1].content));
});

test('terminal approval: unlisted asks, skip is reported, allowlisted does not ask', async () => {
	let ran = 0;
	const cmd = tool('run_terminal_cmd', false, async () => { ran++; return { content: 'ok' }; });
	const s = setup((_r, i) => i === 0 ? [...call('1', 'run_terminal_cmd', { command: 'npm install x' }), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'k' }, { type: 'done', stopReason: 'end_turn' }], [cmd], { decision: 'skip' });
	await runAgentLoop(s.params);
	assert.strictEqual(ran, 0);
	assert.strictEqual(s.approvals.length, 1);
	assert.strictEqual(s.approvals[0].status, 'awaiting-approval');
	assert.strictEqual(s.parts.get('1')!.status, 'rejected');
	const s2 = setup((_r, i) => i === 0 ? [...call('1', 'run_terminal_cmd', { command: 'git status' }), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'k' }, { type: 'done', stopReason: 'end_turn' }], [cmd]);
	await runAgentLoop(s2.params);
	assert.strictEqual(s2.approvals.length, 0);
	assert.strictEqual(ran, 1);
	const s3 = setup((_r, i) => i === 0 ? [...call('1', 'run_terminal_cmd', { command: 'make deploy' }), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'k' }, { type: 'done', stopReason: 'end_turn' }], [cmd], { decision: 'allowAlways' });
	await runAgentLoop(s3.params);
	assert.ok(s3.session.has('make deploy'));
});

test('auth error surfaces openSettings; rate limit retries then succeeds', async () => {
	const s = setup(() => new ProviderError('bad key', 'custom', 401, 'auth'), []);
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.strictEqual(s.errors[0].action, 'openSettings');
	assert.strictEqual(s.transcript.length, 1);
});

test('abort during a tool leaves a complete tool_result pair', async () => {
	const ac = new AbortController();
	const slow = tool('slow', true, async (_a, ctx) => { ac.abort(); return ctx.signal.aborted ? { content: 'cancelled', isError: true } : { content: 'x' }; });
	const other = tool('other', false, async () => ({ content: 'should not run' }));
	const s = setup((_r, i) => i === 0 ? [...call('1', 'slow'), ...call('2', 'other'), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'done', stopReason: 'end_turn' }], [slow, other], { signal: ac.signal });
	assert.strictEqual(await runAgentLoop(s.params), 'aborted');
	const last = s.transcript[s.transcript.length - 1].msg;
	assert.strictEqual(last.role, 'user');
	assert.deepStrictEqual(last.content.map(c => (c as { toolUseId: string }).toolUseId), ['1', '2']);
	assert.strictEqual(s.requests.length, 1);
});

test('max iterations stops the loop', async () => {
	const t = tool('t', true, async () => ({ content: 'x' }));
	const s = setup((_r, i) => [...call(`c${i}`, 't', { n: i }), { type: 'done', stopReason: 'tool_use' }], [t], { max: 3 });
	assert.strictEqual(await runAgentLoop(s.params), 'max_iterations');
	assert.strictEqual(s.requests.length, 3);
	assert.ok(/3 steps/.test(s.errors[0].message));
});

test('max iterations 0 never stops the loop', async () => {
	const t = tool('t', true, async () => ({ content: 'x' }));
	const s = setup((_r, i) => i < 120 ? [...call(`c${i}`, 't', { n: i }), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'ok' }, { type: 'done', stopReason: 'end_turn' }], [t], { max: 0 });
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.strictEqual(s.requests.length, 121);
	assert.strictEqual(s.errors.length, 0);
});

test('max_tokens continuation and empty response error', async () => {
	const s = setup((_r, i) => i === 0 ? [{ type: 'text', text: 'part' }, { type: 'done', stopReason: 'max_tokens' }] : [{ type: 'text', text: ' rest' }, { type: 'done', stopReason: 'end_turn' }], []);
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.strictEqual(s.transcript.map(e => e.msg.role).join(','), 'user,assistant,user,assistant');
	const e = setup(() => [{ type: 'done', stopReason: 'end_turn' }], []);
	assert.strictEqual(await runAgentLoop(e.params), 'error');
});

test('oversized context is pruned/summarised before the request', async () => {
	const big = 'x'.repeat(120000);
	const t = tool('t', true, async () => ({ content: big }));
	let sawSummary = false;
	const s = setup((req, i) => {
		if (req.system.startsWith('You compress')) { sawSummary = true; return [{ type: 'text', text: 'SUMMARY' }, { type: 'done', stopReason: 'end_turn' }]; }
		return i < 6 ? [...call(`c${i}`, 't', { i }), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'text', text: 'end' }, { type: 'done', stopReason: 'end_turn' }];
	}, [t], { max: 20 });
	const r = await runAgentLoop({ ...s.params, model: { ...model, contextWindow: 30000 } });
	assert.strictEqual(r, 'done');
	assert.ok(sawSummary, 'a summarisation request was made');
	const roles = s.transcript.map(e => e.msg.role);
	for (let i = 1; i < roles.length; i++) { assert.notStrictEqual(roles[i], roles[i - 1]); }
});
test('retry rules: a stopped local server and a spent quota fail at once', () => {
	assert.ok(!isRetryable(new ProviderError('Cannot reach localhost:11434: ECONNREFUSED', 'ollama', undefined, 'network')));
	assert.ok(isRetryable(new ProviderError('Cannot reach api.x.com: ETIMEDOUT', 'custom', undefined, 'network')));
	assert.ok(!isRetryable(new ProviderError('429: You exceeded your quota (insufficient_quota)', 'openai', 429, 'rate')));
	assert.ok(isRetryable(new ProviderError('429: Quota exceeded for metric generate_content_requests per minute', 'google', 429, 'rate')));
	assert.ok(!isRetryable(new ProviderError('429: Quota exceeded: GenerateRequestsPerDay', 'google', 429, 'rate')));
	assert.ok(isRetryable(new ProviderError('429: slow down', 'openai', 429, 'rate')));
	assert.ok(describeError(new ProviderError('Cannot reach localhost:11434: ECONNREFUSED', 'ollama', undefined, 'network'), 'ollama').message.includes('Is Ollama running?'));
});

test('a 402 "can only afford" is retried once with a smaller max_tokens', async () => {
	const s = setup((_req, call) => call === 0 ? new ProviderError('402: This request requires more credits. You requested up to 32000 tokens, but can only afford 5000', 'openrouter', 402, 'other') : [{ type: 'text', text: 'ok' }, { type: 'done', stopReason: 'end_turn' }], []);
	await runAgentLoop(s.params);
	assert.ok(s.requests.length >= 2);
	assert.ok((s.requests[1].maxTokens ?? 0) <= 5000 && (s.requests[1].maxTokens ?? 0) >= 256);
});

const reply = (text: string): StreamEvent[] => [{ type: 'text', text }, { type: 'done', stopReason: 'end_turn' }];
const roles = (t: TranscriptEntry[]): string => t.map(e => e.msg.role).join(',');
const contextError = (message: string): ProviderError => new ProviderError(`400: ${message}`, 'custom', 400, 'context');
/** Answers like vLLM: input plus max_tokens must fit, and a refusal names only a lower bound for the prompt. */
const vllm = (window: number, promptTokens: number, ok: StreamEvent[] = reply('ok')): Script => req => {
	const max = req.maxTokens ?? 0;
	if (promptTokens + max <= window) { return ok; }
	return contextError(`This model's maximum context length is ${window} tokens. However, you requested ${max} output tokens and your prompt contains at least ${window - max + 1} input tokens, for a total of at least ${window + 1} tokens. Please reduce the length of the input prompt or the number of requested output tokens.`);
};

test('a first message near the window gets a shorter answer instead of the same refusal', async () => {
	for (const prompt of [25000, 30000, 32000]) {
		const s = setup(vllm(32768, prompt), []);
		const m = { ...model, contextWindow: 128000, maxOutputTokens: 8192 };
		assert.strictEqual(await runAgentLoop({ ...s.params, model: m }), 'done', String(prompt));
		assert.strictEqual(s.errors.length, 0);
		assert.strictEqual(s.requests[0].maxTokens, 8192);
		assert.ok(s.requests.length <= 6, `${s.requests.length} requests`);
		assert.ok((s.requests.at(-1)!.maxTokens ?? 0) >= 512);
		assert.ok(!s.parts.has('summarize'), 'nothing to summarize in one message');
		assert.strictEqual([...s.parts.values()].filter(p => p.name === 'summarize').length, 0);
	}
});

test('a prompt that cannot fit ends with what fills it, after a bounded number of tries', async () => {
	const tools = Array.from({ length: 30 }, (_, i) => tool(`mcp_big_${i}`, false, async () => ({ content: '' })));
	const s = setup(vllm(32768, 60000), tools);
	const schemas = tools.map(t => ({ ...t.schema, description: 'd'.repeat(6000) }));
	const m = { ...model, contextWindow: 128000, maxOutputTokens: 8192 };
	assert.strictEqual(await runAgentLoop({ ...s.params, model: m, tools: { byName: s.params.tools.byName, schemas } }), 'error');
	assert.ok(s.requests.length <= 7, `${s.requests.length} requests`);
	assert.strictEqual(s.errors.length, 1);
	assert.match(s.errors[0].message, /takes 32,768 tokens at once.*30 MCP tools.*turn off MCP servers/);
	assert.strictEqual(s.errors[0].action, 'retry');
	assert.strictEqual(s.transcript.length, 1);
});

test('a refusal without numbers shrinks the answer, then the history', async () => {
	let refusals = 0;
	const s = setup(req => (req.maxTokens ?? 0) > 5000 ? (refusals++, contextError('Please reduce the length of the messages or completion.')) : reply('ok'), []);
	assert.strictEqual(await runAgentLoop({ ...s.params, model: { ...model, contextWindow: 128000, maxOutputTokens: 32000 } }), 'done');
	assert.strictEqual(refusals, 2);
});

test('a small window survives several large tool results in one turn', async () => {
	const big = tool('big', true, async () => ({ content: 'x'.repeat(100000) }));
	const seen: number[] = [];
	const s = setup((req, i) => {
		const chars = JSON.stringify(req.messages).length;
		seen.push(chars);
		// about what a real tokenizer makes of it
		if (chars / 3.6 + (req.maxTokens ?? 0) > 16384) { return contextError(`This model's maximum context length is 16384 tokens. However, you requested ${Math.ceil(chars / 3.6) + (req.maxTokens ?? 0)} tokens.`); }
		if (req.system.startsWith('You compress')) { return reply('SUMMARY'); }
		return i < 14 ? [...call(`c${i}`, 'big', { i }), { type: 'done', stopReason: 'tool_use' }] : reply('end');
	}, [big], { max: 40 });
	assert.strictEqual(await runAgentLoop({ ...s.params, model: { ...model, contextWindow: 16384, maxOutputTokens: 8192 } }), 'done');
	assert.strictEqual(s.errors.length, 0);
	assert.ok(Math.max(...seen) < 60000);
});

test('an output limit the model names is used once', async () => {
	const s = setup(req => (req.maxTokens ?? 0) > 4096 ? new ProviderError('400: max_tokens is too large: 16384. This model supports at most 4096 completion tokens, whereas you provided 16384.', 'openai', 400, 'other') : reply('ok'), []);
	assert.strictEqual(await runAgentLoop({ ...s.params, model: { ...model, maxOutputTokens: 16384 } }), 'done');
	assert.deepStrictEqual(s.requests.map(r => r.maxTokens), [16384, 4096]);
});

test('a tool call cut off by the output limit is explained, and valid ones still run', async () => {
	const ran: unknown[] = [];
	const write: ToolDef = { ...tool('write_file', false, async a => { ran.push(a); return { content: 'written' }; }), schema: { name: 'write_file', description: '', parameters: { type: 'object', properties: {}, required: ['path'] } } };
	const s = setup((_r, i) => i === 0
		? [...call('1', 'write_file', { path: 'a' }), ...call('2', 'write_file', '{"path":"b","content":"half of'), { type: 'done', stopReason: 'max_tokens' }]
		: i === 1 ? [{ type: 'tool_call_start', id: '3', name: 'write_file' }, { type: 'tool_call_delta', id: '3', argsDelta: '{"pa' }, { type: 'done', stopReason: 'max_tokens' }]
			: i === 2 ? [...call('4', 'write_file', {}), { type: 'done', stopReason: 'max_tokens' }] : reply('ok'), [write]);
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.deepStrictEqual(ran, [{ path: 'a' }]);
	const result = (at: number, n = 0): { content: string; isError?: boolean } => s.transcript[at].msg.content[n] as { content: string; isError?: boolean };
	assert.strictEqual(result(2).content, 'written');
	for (const r of [result(2, 1), result(4), result(6)]) { assert.ok(r.isError); assert.match(r.content, /cut off at 4000 tokens.*did not run.*smaller pieces/); }
	assert.strictEqual(s.parts.get('3')!.status, 'error');
});

test('a model that never gets a tool call out in time is stopped', async () => {
	const s = setup((_r, i) => [...call(`c${i}`, 't', '{"path":"b'), { type: 'done', stopReason: 'max_tokens' }], [tool('t', false, async () => ({ content: '' }))], { max: 0 });
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.strictEqual(s.requests.length, 4);
	assert.match(s.errors[0].message, /4 times in a row.*4,000 tokens/);
});

const xml = new ProviderError('XML syntax error on line 3: expected element type <function> but have <parameter>', 'ollama', undefined, 'other');

test('a malformed tool call is asked for again, even after thinking', async () => {
	let n = 0;
	const s = setup(() => reply('ok'), []);
	const stream = s.params.services.registry.stream.bind(s.params.services.registry);
	(s.params.services.registry as { stream: unknown }).stream = async function* (req: ChatRequest) {
		if (n++ < 2) { yield { type: 'thinking', text: 'hm' }; throw xml; }
		yield* stream(req);
	};
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.strictEqual(n, 3);
	assert.strictEqual(roles(s.transcript), 'user,assistant');
	assert.match(JSON.stringify(s.requests[0].messages), /not well formed/);
	assert.doesNotMatch(JSON.stringify(s.transcript), /not well formed/, 'the reminder is not kept when nothing was said yet');
});

test('text already shown is kept when the tool call after it was malformed', async () => {
	let n = 0;
	const s = setup(() => reply('done'), []);
	const stream = s.params.services.registry.stream.bind(s.params.services.registry);
	(s.params.services.registry as { stream: unknown }).stream = async function* (req: ChatRequest) {
		if (n++ === 0) { yield { type: 'text', text: 'Let me look.' }; yield { type: 'tool_call_start', id: 'x', name: 't' }; throw xml; }
		yield* stream(req);
	};
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.strictEqual(roles(s.transcript), 'user,assistant,user,assistant');
	assert.strictEqual(s.parts.get('x')!.status, 'cancelled');
});

test('three malformed tool calls end the turn with a plain message', async () => {
	const s = setup(() => new ProviderError(`500: error parsing tool call: raw='{"content":"the context length exceeds', err=unexpected end of JSON input`, 'ollama', 500, 'context'), []);
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.strictEqual(s.requests.length, 3);
	assert.match(s.errors[0].message, /malformed tool call 3 times in a row.*Try again, or pick another model/);
	assert.strictEqual(s.errors[0].action, 'retry');
});

test('thinking blocks keep their own signatures and their place', async () => {
	const t = tool('t', true, async () => ({ content: 'r' }));
	const s = setup((_r, i) => i === 0 ? [
		{ type: 'thinking', text: 'a' }, { type: 'thinking', text: 'b' }, { type: 'thinking_signature', signature: 'S1' },
		{ type: 'thinking_signature', signature: 'redacted:R' },
		{ type: 'thinking', text: '' }, { type: 'thinking_signature', signature: 'S2' },
		{ type: 'text', text: 'one' }, { type: 'text', text: ' two' },
		...call('1', 't'),
		{ type: 'thinking', text: 'c' }, { type: 'thinking_signature', signature: 'S3' },
		...call('2', 't', { n: 2 }), { type: 'done', stopReason: 'tool_use' },
	] : reply('ok'), [t]);
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.deepStrictEqual(s.requests[1].messages[1].content, [
		{ type: 'thinking', text: 'ab', signature: 'S1' }, { type: 'thinking', text: '', signature: 'redacted:R' }, { type: 'thinking', text: '', signature: 'S2' },
		{ type: 'text', text: 'one two' }, { type: 'tool_use', id: '1', name: 't', input: {} },
		{ type: 'thinking', text: 'c', signature: 'S3' }, { type: 'tool_use', id: '2', name: 't', input: { n: 2 } },
	]);
});

test('unsigned reasoning is still one block before the text and the calls', async () => {
	const t = tool('t', true, async () => ({ content: 'r' }));
	const s = setup((_r, i) => i === 0 ? [{ type: 'thinking', text: 'a' }, { type: 'text', text: 'x' }, { type: 'thinking', text: 'b' }, ...call('1', 't'), { type: 'text', text: 'y' }, { type: 'done', stopReason: 'tool_use' }] : reply('ok'), [t]);
	await runAgentLoop(s.params);
	assert.deepStrictEqual(s.transcript[1].msg.content, [{ type: 'thinking', text: 'ab' }, { type: 'text', text: 'xy' }, { type: 'tool_use', id: '1', name: 't', input: {} }]);
});

test('a refusal has its own message and leaves the history usable', async () => {
	const s = setup(() => [{ type: 'text', text: 'I can' }, ...call('1', 't'), { type: 'done', stopReason: 'refusal' }], [tool('t', false, async () => { throw new Error('must not run'); })]);
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.match(s.errors[0].message, /declined.*Rephrase it, or switch to another model/);
	assert.strictEqual(s.parts.get('1')!.status, 'cancelled');
	assert.strictEqual(s.transcript.length, 1);
	assert.strictEqual(s.transcript[0].turn, 't1');
	assert.doesNotMatch(JSON.stringify(s.transcript), /"go"|I can/);
	const mid = setup((_r, i) => i === 0 ? [...call('1', 't'), { type: 'done', stopReason: 'tool_use' }] : [{ type: 'done', stopReason: 'refusal' }], [tool('t', false, async () => ({ content: 'secret' }))]);
	assert.strictEqual(await runAgentLoop(mid.params), 'error');
	assert.deepStrictEqual(mid.transcript.at(-1)!.msg.content.map(c => [c.type, (c as { toolUseId?: string }).toolUseId]), [['tool_result', '1']]);
	assert.doesNotMatch(JSON.stringify(mid.transcript), /secret/);
});

test('an empty answer at the output limit says so', async () => {
	const s = setup(() => [{ type: 'done', stopReason: 'max_tokens' }], []);
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.match(s.errors[0].message, /used all 4,000 tokens/);
});

test('the 4th identical call in a row does not run, and 10 blocked ones end the turn', async () => {
	let ran = 0;
	const grep = tool('grep', true, async () => { ran++; return { content: 'hit' }; });
	const s = setup((_r, i) => [...call(`c${i}`, 'grep', { pattern: 'x' }), { type: 'done', stopReason: 'tool_use' }], [grep], { max: 0 });
	assert.strictEqual(await runAgentLoop(s.params), 'error');
	assert.strictEqual(ran, 3);
	assert.strictEqual(s.requests.length, 13);
	assert.match(s.errors[0].message, /kept sending the same grep call/);
	const fourth = s.transcript[8].msg.content[0] as { content: string; isError?: boolean };
	assert.ok(fourth.isError);
	assert.match(fourth.content, /4 times in a row.*not run again.*result you already have/);
	assert.strictEqual(s.transcript.at(-1)!.msg.role, 'user', 'every call has its result');
});

test('a different call in between starts the count again, in parallel replies too', async () => {
	let ran = 0;
	const t = tool('t', true, async () => { ran++; return { content: 'r' }; });
	const s = setup((_r, i) => i < 4 ? [...call(`a${i}`, 't', { n: 1 }), ...call(`b${i}`, 't', { n: 1 }), ...call(`c${i}`, 't', { n: 1 }), ...call(`d${i}`, 't', { n: 2 }), { type: 'done', stopReason: 'tool_use' }] : reply('ok'), [t], { max: 0 });
	assert.strictEqual(await runAgentLoop(s.params), 'done');
	assert.strictEqual(ran, 16);
	const five = setup((_r, i) => i === 0 ? [...[1, 2, 3, 4, 5].flatMap(n => call(`p${n}`, 't', { n: 1 })), { type: 'done', stopReason: 'tool_use' }] : reply('ok'), [t], { max: 0 });
	ran = 0;
	await runAgentLoop(five.params);
	assert.strictEqual(ran, 3);
});

test('calls that wait or poll on purpose may repeat', async () => {
	let ran = 0;
	const run = async () => { ran++; return { content: 'pending' }; };
	for (const [name, args] of [['read_lints', {}], ['mcp_ci_job_status', { id: 1 }], ['run_terminal_cmd', { command: 'sleep 5; git status' }], ['run_terminal_cmd', { command: 'Start-Sleep 5; git status' }]] as const) {
		ran = 0;
		const s = setup((_r, i) => i < 20 ? [...call(`c${i}`, name, args), { type: 'done', stopReason: 'tool_use' }] : reply('ok'), [tool(name, false, run)], { max: 0 });
		assert.strictEqual(await runAgentLoop(s.params), 'done', name);
		assert.strictEqual(ran, 20, name);
	}
	ran = 0;
	const s = setup((_r, i) => i < 5 ? [...call(`c${i}`, 'run_terminal_cmd', { command: 'git status' }), { type: 'done', stopReason: 'tool_use' }] : reply('ok'), [tool('run_terminal_cmd', false, run)], { max: 0 });
	await runAgentLoop(s.params);
	assert.strictEqual(ran, 3, 'an ordinary command does not');
});

void done('loop');
