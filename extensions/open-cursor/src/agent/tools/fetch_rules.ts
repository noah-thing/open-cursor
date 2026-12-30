/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import type { ToolDef } from './types';

interface Args { names?: string[] }

export const fetchRules: ToolDef<Args> = {
	readOnly: true,
	schema: {
		name: 'fetch_rules',
		description: 'Load the full text of the rules and skills listed in the system prompt, by name. Call it when a description matches the task or the user names one.',
		parameters: {
			type: 'object',
			properties: { names: { type: 'array', items: { type: 'string' }, description: 'Rule or skill names.' } },
			required: ['names'],
		},
	},
	async run(args, ctx) {
		const names = Array.isArray(args.names) ? args.names.map(String) : [];
		const rules = await ctx.getAgentRules();
		const found = names.map(n => rules.find(r => r.name === n)).filter((r): r is NonNullable<typeof r> => !!r);
		const missing = names.filter(n => !rules.some(r => r.name === n));
		const parts = found.map(r => `## ${r.name}\n${r.content}`);
		if (missing.length) { parts.push(`Not found: ${missing.join(', ')}. Available: ${rules.map(r => r.name).join(', ') || 'none'}.`); }
		return { content: parts.join('\n\n') || 'No names given.', isError: !found.length && names.length > 0 };
	},
	title(args, status) {
		const n = (args.names ?? []).join(', ');
		return status === 'done' ? `Loaded ${n}` : `Loading ${n}`;
	},
};
