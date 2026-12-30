/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Collects a streamed reply so it can go back to the model the way it was written. Pure.
 *--------------------------------------------------------------------------------------------*/

import type { LLMContent } from '../providers/types';

type Segment = Extract<LLMContent, { type: 'thinking' | 'text' }> | { type: 'call'; id: string };

export class Reply {
	private readonly parts: Segment[] = [];

	get text(): string { return this.parts.map(s => s.type === 'text' ? s.text : '').join(''); }
	get hasThinking(): boolean { return this.parts.some(s => s.type === 'thinking'); }

	addText(text: string): void {
		const last = this.parts[this.parts.length - 1];
		if (last?.type === 'text') { last.text += text; } else { this.parts.push({ type: 'text', text }); }
	}

	addThinking(text: string): void {
		const last = this.parts[this.parts.length - 1];
		if (last?.type === 'thinking' && !last.signature) { last.text += text; } else { this.parts.push({ type: 'thinking', text }); }
	}

	/** A signature ends the block before it. A redacted block is nothing but its signature. */
	addSignature(signature: string): void {
		const last = this.parts[this.parts.length - 1];
		if (last?.type === 'thinking' && !last.signature && !signature.startsWith('redacted:')) { last.signature = signature; } else { this.parts.push({ type: 'thinking', text: '', signature }); }
	}

	addCall(id: string): void {
		if (!this.parts.some(s => s.type === 'call' && s.id === id)) { this.parts.push({ type: 'call', id }); }
	}

	/** The assistant message. `calls` holds the tool calls that finished; the rest are left out. */
	content(calls: ReadonlyMap<string, Extract<LLMContent, { type: 'tool_use' }>>): LLMContent[] {
		const out: LLMContent[] = [];
		for (const s of this.parts) {
			if (s.type === 'call') { const c = calls.get(s.id); if (c) { out.push(c); } }
			// a block of only whitespace is not text; Anthropic rejects it for the rest of the chat
			else if (s.type === 'thinking' || s.text.trim()) { out.push(s); }
		}
		// signed blocks are only valid in the order they came
		if (out.some(c => c.type === 'thinking' && c.signature)) { return out; }
		const thinking = out.map(c => c.type === 'thinking' ? c.text : '').join('');
		const text = this.text;
		return [
			// unsigned reasoning is kept too: DeepSeek and others need it back; Anthropic drops blocks without a signature
			...(thinking ? [{ type: 'thinking' as const, text: thinking }] : []),
			...(text.trim() ? [{ type: 'text' as const, text }] : []),
			...out.filter(c => c.type === 'tool_use'),
		];
	}
}
