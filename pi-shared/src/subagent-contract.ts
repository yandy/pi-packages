/**
 * Child-execution lifecycle contract and persisted completion record, shared by the
 * workspace extensions that produce and consume them.
 *
 * `pi-subagents` publishes the four child lifecycle events on the Pi event bus and appends
 * a `subagents:record` custom entry to the parent session on every completion; `pi-sandbox`
 * links child sessions for permission escalation and `pi-context-insight` rebuilds agent
 * families from those entries. This module owns the wire names, the payload/record shapes
 * and the parsers only — the publisher, the fail-closed routing and the report
 * reconstruction stay with their packages. No host runtime imports and no cross-call state.
 *
 * Third-party producers may still emit payloads by hand: unknown fields are ignored and
 * malformed input yields `undefined` (or a documented default) instead of a half-valid cast
 * object, so consumers never route or report on fields that failed validation.
 */

/** Emitted at the start of a child run, before the session is created. */
export const SUBAGENT_CHILD_SPAWNING = "subagents:child:spawning";

/**
 * Emitted after the child session is created, immediately before the child's extensions
 * are bound. Carries the child session id consumers need to register the session.
 */
export const SUBAGENT_CHILD_SESSION_CREATED = "subagents:child:session-created";

/** Emitted after the child's prompt resolves (normal, steered, or aborted). */
export const SUBAGENT_CHILD_COMPLETED = "subagents:child:completed";

/**
 * Emitted when the child's **session record** is torn down — eviction sweep, session
 * switch, or manager disposal — not when a run finishes. For per-run completion use
 * `SUBAGENT_CHILD_COMPLETED`.
 */
export const SUBAGENT_CHILD_DISPOSED = "subagents:child:disposed";

/** Payload for `subagents:child:spawning`. */
export interface ChildSpawningEvent {
	agentName: string;
	parentSessionId?: string;
}

/** Payload for `subagents:child:session-created`. */
export interface ChildSessionCreatedEvent {
	/** Child session id — the registry key. Unique per child; concurrent
	 * siblings of the same parent occupy distinct keys. */
	sessionId: string;
	parentSessionId?: string;
}

/** Payload for `subagents:child:completed`. */
export interface ChildCompletedEvent {
	sessionDir: string;
	agentName: string;
	/** True if the run was hard-aborted (max turns + grace exceeded). */
	aborted: boolean;
	/** True if the run was steered to wrap up (soft turn limit) but finished. */
	steered: boolean;
}

/** Payload for `subagents:child:disposed`. */
export interface ChildDisposedEvent {
	/** Child session id — the registry key. Must match `session-created`. */
	sessionId: string;
}

/** Non-blank string, trimmed; used for identifiers that must be usable as keys. */
function identifier(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

/** Non-blank string kept verbatim; display text must not be rewritten by the parser. */
function nonBlankString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Any string verbatim (empty strings are meaningful content, not missing data). */
function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** Finite number, or `undefined`; rejects `NaN` and `±Infinity` so ordering and sums stay sane. */
function optionalFinite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Validate a `subagents:child:session-created` payload.
 *
 * Returns `undefined` unless the payload is an object with a non-blank string `sessionId`;
 * a `parentSessionId` that is present must also be a non-blank string — a malformed parent
 * id is not "no parent", so the whole event is rejected and the child stays unlinked
 * (fail-closed) instead of being routed to an unresolvable parent.
 */
export function parseChildSessionCreatedEvent(data: unknown): ChildSessionCreatedEvent | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const input = data as Record<string, unknown>;
	const sessionId = identifier(input.sessionId);
	if (sessionId === undefined) return undefined;

	const event: ChildSessionCreatedEvent = { sessionId };
	if (input.parentSessionId !== undefined) {
		const parentSessionId = identifier(input.parentSessionId);
		if (parentSessionId === undefined) return undefined;
		event.parentSessionId = parentSessionId;
	}
	return event;
}

/**
 * Validate a `subagents:child:disposed` payload.
 *
 * Returns `undefined` unless the payload is an object with a non-blank string `sessionId`.
 */
export function parseChildDisposedEvent(data: unknown): ChildDisposedEvent | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const sessionId = identifier((data as Record<string, unknown>).sessionId);
	return sessionId === undefined ? undefined : { sessionId };
}

/** The customType under which completed-subagent records are persisted. */
export const SUBAGENT_RECORD_CUSTOM_TYPE = "subagents:record";

/**
 * Lifetime usage components persisted with a record. Summed per agent, so `cacheRead` is
 * excluded (each call's cacheRead is the cached prefix re-read, not additive) and `cost`
 * travels separately as `lifetimeCost`.
 */
export interface SubagentLifetimeUsage {
	input: number;
	output: number;
	cacheWrite: number;
}

/** Fields persisted on each `subagents:record` entry. */
export interface SubagentRecordData {
	id: string;
	type: string;
	description: string;
	status: string;
	result?: string;
	error?: string;
	startedAt: number;
	completedAt?: number;
	toolUses?: number;
	modelName?: string;
	thinking?: string;
	outputFile?: string;
	lifetimeUsage?: SubagentLifetimeUsage;
	lifetimeCost?: number;
}

/** Three finite components, or `undefined`; extra keys (e.g. a nested `cost`) are dropped. */
function parseLifetimeUsage(value: unknown): SubagentLifetimeUsage | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const usage = value as Record<string, unknown>;
	const input = optionalFinite(usage.input);
	const output = optionalFinite(usage.output);
	const cacheWrite = optionalFinite(usage.cacheWrite);
	if (input === undefined || output === undefined || cacheWrite === undefined) return undefined;
	return { input, output, cacheWrite };
}

/**
 * Validate one persisted `subagents:record` payload.
 *
 * Returns `undefined` unless the payload is an object with non-blank `id` and `status` — the
 * two fields every reader keys on, and the writer always persists. Everything else gets a
 * documented default instead of being copied through:
 *
 * - `type` defaults to `"unknown"`, `description` to the record id;
 * - `startedAt` falls back to `fallbackStartedAt` (the entry timestamp at the call site),
 *   and to `0` when that fallback is not a finite number, so ordering never sees `NaN`;
 * - numeric fields are kept only when finite, `lifetimeUsage` only when all three
 *   components are finite numbers; unknown fields are dropped.
 */
export function parseSubagentRecordData(data: unknown, fallbackStartedAt: number): SubagentRecordData | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const input = data as Record<string, unknown>;
	const id = identifier(input.id);
	if (id === undefined) return undefined;
	const status = identifier(input.status);
	if (status === undefined) return undefined;

	const record: SubagentRecordData = {
		id,
		type: nonBlankString(input.type) ?? "unknown",
		description: nonBlankString(input.description) ?? id,
		status,
		startedAt: optionalFinite(input.startedAt) ?? optionalFinite(fallbackStartedAt) ?? 0,
	};

	const result = optionalString(input.result);
	if (result !== undefined) record.result = result;
	const error = optionalString(input.error);
	if (error !== undefined) record.error = error;
	const completedAt = optionalFinite(input.completedAt);
	if (completedAt !== undefined) record.completedAt = completedAt;
	const toolUses = optionalFinite(input.toolUses);
	if (toolUses !== undefined) record.toolUses = toolUses;
	const modelName = optionalString(input.modelName);
	if (modelName !== undefined) record.modelName = modelName;
	const thinking = optionalString(input.thinking);
	if (thinking !== undefined) record.thinking = thinking;
	const outputFile = optionalString(input.outputFile);
	if (outputFile !== undefined) record.outputFile = outputFile;
	const lifetimeUsage = parseLifetimeUsage(input.lifetimeUsage);
	if (lifetimeUsage !== undefined) record.lifetimeUsage = lifetimeUsage;
	const lifetimeCost = optionalFinite(input.lifetimeCost);
	if (lifetimeCost !== undefined) record.lifetimeCost = lifetimeCost;
	return record;
}
