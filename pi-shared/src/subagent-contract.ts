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

/**
 * Non-blank string kept verbatim, or `undefined`. Session ids and the record's `id`/`status` use it:
 * they are joined into paths and compared as keys, so a whitespace-only value is treated as missing,
 * while any other value — including surrounding spaces — is returned exactly as persisted.
 */
function nonBlankString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Any string verbatim (empty and whitespace-only strings are values, not missing data), or
 * `undefined` when the value is not a string. `type`/`description` and the optional text fields use
 * it so the reader never rewrites what the writer persisted.
 */
function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Any number, or `undefined` when the value is not a number. `NaN`/`±Infinity` are kept: the
 * writer's `typeof === "number"` rule is the contract here, and a tightener would silently change
 * which persisted values survive a round trip.
 */
function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

/** Finite component, or `undefined`; used only by `lifetimeUsage`, whose sums must stay sane. */
function finiteComponent(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Validate a `subagents:child:session-created` payload.
 *
 * Returns `undefined` unless the payload is an object with a non-blank string `sessionId`. A
 * `parentSessionId` that is not a non-blank string is treated as **absent** — the same reading the
 * permission routing always had — because a child with no resolvable parent is exactly the case
 * fail-closed routing expects, and dropping the whole event would lose the child id as well.
 */
export function parseChildSessionCreatedEvent(data: unknown): ChildSessionCreatedEvent | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const input = data as Record<string, unknown>;
	const sessionId = nonBlankString(input.sessionId);
	if (sessionId === undefined) return undefined;

	const event: ChildSessionCreatedEvent = { sessionId };
	const parentSessionId = nonBlankString(input.parentSessionId);
	if (parentSessionId !== undefined) event.parentSessionId = parentSessionId;
	return event;
}

/**
 * Validate a `subagents:child:disposed` payload.
 *
 * Returns `undefined` unless the payload is an object with a non-blank string `sessionId`.
 */
export function parseChildDisposedEvent(data: unknown): ChildDisposedEvent | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const sessionId = nonBlankString((data as Record<string, unknown>).sessionId);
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
	const input = finiteComponent(usage.input);
	const output = finiteComponent(usage.output);
	const cacheWrite = finiteComponent(usage.cacheWrite);
	if (input === undefined || output === undefined || cacheWrite === undefined) return undefined;
	return { input, output, cacheWrite };
}

/**
 * Validate one persisted `subagents:record` payload.
 *
 * Returns `undefined` unless the payload is an object with non-blank `id` and `status` — the
 * two fields every reader keys on, and the writer always persists. Everything else either keeps
 * the writer's value or gets a documented default:
 *
 * - `id`/`status` are rejected when whitespace-only but returned verbatim otherwise (no trimming:
 *   callers join ids into file paths and compare them against session ids);
 * - `type` defaults to `"unknown"`, `description` to the record id — only when the value is absent
 *   or not a string; empty and whitespace-only strings are kept verbatim, like the previous reader;
 * - `startedAt` is kept whenever it is a number (`NaN` included, matching the writer's
 *   `typeof === "number"` rule) and falls back to `fallbackStartedAt` only when it is not a number;
 * - `completedAt`/`toolUses`/`lifetimeCost` follow the same `typeof === "number"` rule;
 * - `lifetimeUsage` is kept only when `input`/`output`/`cacheWrite` are all finite numbers;
 *   unknown fields are dropped.
 */
export function parseSubagentRecordData(data: unknown, fallbackStartedAt: number): SubagentRecordData | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const input = data as Record<string, unknown>;
	const id = nonBlankString(input.id);
	if (id === undefined) return undefined;
	const status = nonBlankString(input.status);
	if (status === undefined) return undefined;

	const record: SubagentRecordData = {
		id,
		type: optionalString(input.type) ?? "unknown",
		description: optionalString(input.description) ?? id,
		status,
		startedAt: optionalNumber(input.startedAt) ?? fallbackStartedAt,
	};

	const result = optionalString(input.result);
	if (result !== undefined) record.result = result;
	const error = optionalString(input.error);
	if (error !== undefined) record.error = error;
	const completedAt = optionalNumber(input.completedAt);
	if (completedAt !== undefined) record.completedAt = completedAt;
	const toolUses = optionalNumber(input.toolUses);
	if (toolUses !== undefined) record.toolUses = toolUses;
	const modelName = optionalString(input.modelName);
	if (modelName !== undefined) record.modelName = modelName;
	const thinking = optionalString(input.thinking);
	if (thinking !== undefined) record.thinking = thinking;
	const outputFile = optionalString(input.outputFile);
	if (outputFile !== undefined) record.outputFile = outputFile;
	const lifetimeUsage = parseLifetimeUsage(input.lifetimeUsage);
	if (lifetimeUsage !== undefined) record.lifetimeUsage = lifetimeUsage;
	const lifetimeCost = optionalNumber(input.lifetimeCost);
	if (lifetimeCost !== undefined) record.lifetimeCost = lifetimeCost;
	return record;
}
