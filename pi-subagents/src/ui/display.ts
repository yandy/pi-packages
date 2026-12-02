/**
 * display.ts — Pure formatting helpers and display utilities for agent UI.
 *
 * All functions are stateless (no widget lifecycle, no cross-call state). Message text
 * comes from the host `contentText` helper so separators match Pi's own components.
 * Consumed by the widget, the menu, tool modules, and the notification renderer.
 */

import { contentText } from "@earendil-works/pi-ai";
import type { AgentConfigLookup } from "../config/agent-types";
import type { AgentInvocation, SessionMessage, SubagentType } from "../types";

// ---- Types ----

/** Content shape accepted by the host `contentText` helper (string or content blocks). */
type MessageContent = Parameters<typeof contentText>[0];

export type Theme = {
	fg(color: string, text: string): string;
	bold(text: string): string;
};

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
	displayName: string;
	description: string;
	subagentType: string;
	toolUses: number;
	tokens: string;
	/** Formatted lifetime USD cost, or empty/undefined when no cost has been recorded. */
	cost?: string;
	durationMs: number;
	status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "background";
	/** Human-readable description of what the agent is currently doing. */
	activity?: string;
	/** Current spinner frame index (for animated running indicator). */
	spinnerFrame?: number;
	/** Short display model name (always shown; falls back to parent model when unset). */
	modelName?: string;
	/** Notable config tags (e.g. ["thinking: high", "inherit context"]). */
	tags?: string[];
	/** Current turn count. */
	turnCount?: number;
	/** Effective max turns (undefined = unlimited). */
	maxTurns?: number;
	agentId?: string;
	error?: string;
}

// ---- Constants ----

/** Braille spinner frames for animated running indicator. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Statuses that indicate an error/non-success outcome (used for linger behavior and icon rendering). */
export const ERROR_STATUSES = new Set(["error", "aborted", "steered", "stopped"]);

/** Tool name → human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
	read: "reading",
	bash: "running command",
	edit: "editing",
	write: "writing",
	grep: "searching",
	find: "finding files",
	ls: "listing",
};

// ---- Pure formatters ----

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
	return `${count} token`;
}

/** Format USD cost consistently with Pi's session footer. */
export function formatCost(cost: number): string {
	return `$${cost.toFixed(3)}`;
}

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `↻N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (↻2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ↻2)"    — both
 */
export function formatSessionTokens(tokens: number, percent: number | null, theme: Theme, compactions = 0): string {
	const tokenStr = formatTokens(tokens);
	const annot: string[] = [];
	if (percent !== null) {
		const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
		annot.push(theme.fg(color, `${Math.round(percent)}%`));
	}
	if (compactions > 0) {
		annot.push(theme.fg("dim", `↻${compactions}`));
	}
	if (annot.length === 0) return tokenStr;
	const sep = theme.fg("dim", " · ");
	return `${tokenStr} ${theme.fg("dim", "(")}${annot.join(sep)}${theme.fg("dim", ")")}`;
}

/** Format turn count with optional max limit: "⟳5≤30" or "⟳5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
	return maxTurns != null ? `⟳${turnCount}≤${maxTurns}` : `⟳${turnCount}`;
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Format duration from start/completed timestamps. */
export function formatDuration(startedAt: number, completedAt?: number): string {
	if (completedAt) return formatMs(completedAt - startedAt);
	return `${formatMs(Date.now() - startedAt)} (running)`;
}

// ---- Display helpers ----

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType, registry: AgentConfigLookup): string {
	const config = registry.resolveAgentConfig(type);
	return config.displayName ?? config.name;
}

/** Short label for prompt mode: "append" for append, nothing for replace (the default). */
export function getPromptModeLabel(type: SubagentType, registry: AgentConfigLookup): string | undefined {
	const config = registry.resolveAgentConfig(type);
	return config.promptMode === "append" ? "append" : undefined;
}

/** Mode label is not included — callers add it where they want it. */
export function buildInvocationTags(invocation: AgentInvocation | undefined): { modelName?: string; tags: string[] } {
	const tags: string[] = [];
	if (!invocation) return { tags };
	if (invocation.thinking) tags.push(`thinking: ${invocation.thinking}`);
	if (invocation.inheritContext) tags.push("inherit context");
	if (invocation.runInBackground) tags.push("background");
	if (invocation.maxTurns != null) tags.push(`max turns: ${invocation.maxTurns}`);
	if (invocation.timeout != null) tags.push(`timeout: ${invocation.timeout}s`);
	return { modelName: invocation.modelName, tags };
}

/** Truncate text to a single line, max `len` chars. */
function truncateLine(text: string, len = 60): string {
	const line =
		text
			.split("\n")
			.find((l) => l.trim())
			?.trim() ?? "";
	if (line.length <= len) return line;
	return `${line.slice(0, len)}…`;
}

/** Concatenate a message's text blocks (mirrors how pi's components read a message). */
function messageText(message: SessionMessage | undefined): string {
	if (!message) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content !== "string" && !Array.isArray(content)) return "";
	// Joined with "\n", not "": `truncateLine` takes the first non-empty line, so
	// a text → toolCall → text message must expose each text run as its own line
	// (joining with "" would fuse "First." and "Second." into a single line).
	return contentText(content as MessageContent);
}

/** Build a human-readable activity string from currently-running tools or the in-flight message. */
export function describeActivity(activeTools: ReadonlyMap<string, string>, message?: SessionMessage): string {
	if (activeTools.size > 0) {
		const groups = new Map<string, number>();
		for (const toolName of activeTools.values()) {
			const action = TOOL_DISPLAY[toolName] ?? toolName;
			groups.set(action, (groups.get(action) ?? 0) + 1);
		}

		const parts: string[] = [];
		for (const [action, count] of groups) {
			if (count > 1) {
				parts.push(`${action} ${count} ${action === "searching" ? "patterns" : "files"}`);
			} else {
				parts.push(action);
			}
		}
		return `${parts.join(", ")}…`;
	}

	// No tools active — show truncated message text if available
	const text = messageText(message);
	if (text.trim().length > 0) {
		return truncateLine(text);
	}

	return "thinking…";
}
