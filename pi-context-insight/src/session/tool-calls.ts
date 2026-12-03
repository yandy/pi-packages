import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** A `toolCall` content block, narrowed from the untrusted message content of a transcript. */
export interface ToolCallBlock {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

/**
 * Tool call blocks of one message's content. Every collector (events, tools, files, commands,
 * steps) walks the same untrusted `content` array: one narrowing here keeps them from each
 * carrying its own cast, and keeps a malformed block meaning the same thing everywhere.
 */
export function toolCallBlocks(content: unknown): ToolCallBlock[] {
	if (!Array.isArray(content)) return [];
	const blocks: ToolCallBlock[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const {
			type,
			id,
			name,
			arguments: args,
		} = block as {
			type?: unknown;
			id?: unknown;
			name?: unknown;
			arguments?: unknown;
		};
		if (type !== "toolCall" || typeof id !== "string" || typeof name !== "string") continue;
		blocks.push({ id, name, arguments: (args as Record<string, unknown>) ?? {} });
	}
	return blocks;
}

/** A tool call plus the timestamp of the assistant message that issued it. */
export interface TimedToolCall extends ToolCallBlock {
	timestamp: number;
}

/** Every tool call in the transcript, in entry order. */
export function collectToolCalls(entries: readonly SessionEntry[]): TimedToolCall[] {
	const calls: TimedToolCall[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const parsed = Date.parse(entry.timestamp);
		const timestamp = Number.isFinite(parsed) ? parsed : 0;
		for (const block of toolCallBlocks(entry.message.content)) calls.push({ ...block, timestamp });
	}
	return calls;
}
