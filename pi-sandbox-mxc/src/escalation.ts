import type { SandboxMode } from "./policy";
import type { ProactiveEscalationLimiter } from "./proactive-escalation-limiter";

/** Only these targets are strictly wider than the effective mode for the current call. */
export const WIDER_MODES: Record<string, readonly SandboxMode[]> = {
	"read-only": ["workspace-write", "danger-full-access"],
	"workspace-write": ["danger-full-access"],
};

export function isStrictlyWider(effective: SandboxMode, requested: string): boolean {
	return (WIDER_MODES[effective] ?? []).includes(requested as SandboxMode);
}

/** Runtime approval whitelist: RPC values are not trusted merely because of their TS declaration. */
export const APPROVAL_DENY = "Deny";
export const APPROVAL_ALLOW = "Allow once";
/** Deny stays first so the host's default selection cannot accidentally grant access. */
export const ESCALATION_OPTIONS = [APPROVAL_DENY, APPROVAL_ALLOW] as const;

const MALFORMED_ESCALATION = "invalid escalation: this call was rejected before execution (nothing ran).";
const ESCALATION_FIX =
	'Fix: to run without escalation, omit BOTH fields or send JSON null for BOTH; to escalate, send sandbox_permissions ("workspace-write" | "danger-full-access") with a one-sentence justification.';

export function validateEscalationArgs(
	sandboxPermissions: string | undefined,
	justification: string | undefined,
): void {
	if (sandboxPermissions !== undefined && justification === undefined) {
		throw new Error(
			`${MALFORMED_ESCALATION} Cause: sandbox_permissions was sent without justification. ${ESCALATION_FIX}`,
		);
	}
	if (justification !== undefined && sandboxPermissions === undefined) {
		throw new Error(
			`${MALFORMED_ESCALATION} Cause: justification was sent without sandbox_permissions. ${ESCALATION_FIX}`,
		);
	}
	if (justification !== undefined && justification.trim().length === 0) {
		throw new Error(`${MALFORMED_ESCALATION} Cause: justification was empty. ${ESCALATION_FIX}`);
	}
}

/** JSON null, string null in any case, and blank strings all mean that no escalation was requested. */
export function normalizeEscalationValue(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.toLowerCase() === "null") return undefined;
	return trimmed;
}

export const PLACEHOLDER_KEYS = ["sandbox_permissions", "justification"] as const;

/**
 * Strip placeholder strings before pi's argument validation without mutating the recorded model args.
 * Real requests and malformed non-placeholder values remain untouched for normal validation.
 */
export function stripEscalationPlaceholders<T>(args: T): T {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
	const record = args as Record<string, unknown>;
	let stripped: Record<string, unknown> | undefined;
	for (const key of PLACEHOLDER_KEYS) {
		if (!(key in record)) continue;
		const value = record[key];
		if (typeof value !== "string" || normalizeEscalationValue(value) !== undefined) continue;
		stripped ??= { ...record };
		delete stripped[key];
	}
	return (stripped ?? args) as T;
}

// Model-visible markers shared by the fs fence and shell denial classification; their literal
// text is part of the tool-facing protocol and must stay stable.

/** 模型可见的拒绝标记（fs 围栏与 shell denial 分类共用，逐字勿改）。 */
export function sandboxDenialMarker(mode: SandboxMode): string {
	return `[sandbox: file access denied under ${mode} mode]`;
}

/** 拒绝后的同轮提权提示：同时给出无需提权即可写入的会话 temp 根。 */
export function escalationHintMarker(subject: "command" | "operation", tempRoot: string): string {
	return `[sandbox: escalation available — writable here: the workspace + the session temp dir ${tempRoot}; retry this exact ${subject} once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`;
}

/** 项目配置目录位于可写 workspace 内但仍被保护；不能给出通用 writable-root 建议。 */
export function protectedPathHintMarker(subject: "command" | "operation" = "operation"): string {
	return `[sandbox: escalation available — this is pi's project configuration directory. In workspace-write, confined shell reads may be denied or appear empty or hidden, and the write/edit fence always denies writes there even through extra writable roots. Use the built-in \`read\` tool to inspect a single file; if the shell must read this directory, escalate to danger-full-access. Retry this exact ${subject} once with sandbox_permissions (danger-full-access) + justification; the approval prompt asks the user]`;
}

/** A grant applies only to the call that requested it. */
export function escalationAppliedMarker(mode: SandboxMode): string {
	return `[sandbox: this call ran with a one-shot escalation to "${mode}"; the approval covered this call only — later calls are confined again]`;
}

export function proactiveEscalationRateLimitedMarker(mode: SandboxMode): string {
	return `[sandbox: proactive escalation was rate-limited — no approval prompt was shown; the call ran under "${mode}" mode. Do not retry it proactively or rewrite it to bypass the sandbox. If a confined call returns a denial marker, retry that exact call once with escalation.]`;
}

/** Text appended through context_with_system after a proactive token is spent; never persisted as history. */
export function proactiveTokenConsumedReminder(): string {
	return [
		"<sandbox-escalation-budget>",
		"Automatic note from pi-sandbox-mxc, not a user message. Each proactive escalation request that entered approval spent one token from the process-wide proactive-approval budget (rate-limited ones spent none). Tokens are never refunded, whatever the user answered, and the budget is rate-limited: once it is empty, proactive requests show no prompt and run under the current mode. Retrying after a real denial marker spends none of it.",
		"</sandbox-escalation-budget>",
	].join("\n");
}

export interface ProactiveReminderMessage {
	role: "user";
	content: { type: "text"; text: string }[];
	timestamp: number;
}

/** Pure context_with_system helper: preserve every message and append only the transient reminder. */
export function appendProactiveTokenConsumedReminder<T>(
	messages: readonly T[],
	now: () => number = Date.now,
): [...T[], ProactiveReminderMessage] {
	return [
		...messages,
		{ role: "user", content: [{ type: "text", text: proactiveTokenConsumedReminder() }], timestamp: now() },
	];
}

export interface DenialReasonPrompt {
	title: string;
	placeholder: string;
}

/** `choice` stays unknown until the exact approval whitelist checks it. */
export interface EscalationDecision {
	choice: unknown;
	reason?: string;
}

/** One complete select → optional Deny-reason interaction. */
export interface EscalationUI {
	hasUI: boolean;
	ask(title: string, options: string[], denialReason?: DenialReasonPrompt): Promise<EscalationDecision>;
}

export interface EscalationRequest {
	requestedMode: string;
	justification: string;
	effectiveMode: SandboxMode;
	subject: "command" | "operation";
	summary: string;
}

export const DENIAL_REASON_PROMPT: DenialReasonPrompt = {
	title: "Why deny? (optional — the model will see it)",
	placeholder: "e.g. never touch files outside the workspace",
};

export function sanitizeDenialReason(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (collapsed.length === 0) return undefined;
	return collapsed.length > 500 ? `${collapsed.slice(0, 500)}…` : collapsed;
}

function denialReasonSuffix(raw: string | undefined): string {
	const reason = sanitizeDenialReason(raw);
	return reason === undefined ? "" : `. The user's reason: ${reason}`;
}

export interface ProactiveEscalationAdmission {
	channel: EscalationUI;
	rateLimited: boolean;
}

/**
 * Admission for the proactive track only. A real denial retry bypasses this function entirely.
 * Channel resolution precedes the synchronous charge, so no-channel calls cannot spend a token.
 */
export function admitProactiveEscalation(
	channel: EscalationUI,
	limiter: ProactiveEscalationLimiter,
	onTokenConsumed?: () => void,
): ProactiveEscalationAdmission {
	if (!channel.hasUI) return { channel, rateLimited: false };
	if (!limiter.tryConsume()) return { channel, rateLimited: true };
	onTokenConsumed?.();
	return { channel, rateLimited: false };
}

/** Validate, approve, and return a one-shot mode. Every failure rejects before the caller can execute. */
export async function approveEscalation(request: EscalationRequest, ui: EscalationUI): Promise<SandboxMode> {
	const { requestedMode, justification, effectiveMode, subject, summary } = request;
	if (requestedMode === effectiveMode) return effectiveMode;
	if (!isStrictlyWider(effectiveMode, requestedMode)) {
		throw new Error(
			`sandbox escalation to "${requestedMode}" is not strictly wider than this call's current "${effectiveMode}" mode — nothing was executed. Run the call as-is, or escalate to "danger-full-access".`,
		);
	}
	if (!ui.hasUI) {
		throw new Error(
			`sandbox escalation to "${requestedMode}" requires approval, but no approval channel is available — nothing was executed. This happens in headless and cross-process subagents: do the work inside the writable roots, or ask the user to run /permission ${requestedMode} in their main session and retry.`,
		);
	}
	const decision = await ui.ask(
		[
			`Sandbox escalation: allow this ${subject} under "${requestedMode}"?`,
			"",
			`Reason: ${justification}`,
			`${subject === "command" ? "Command" : "Path"}: ${summary}`,
		].join("\n"),
		[...ESCALATION_OPTIONS],
		DENIAL_REASON_PROMPT,
	);
	if (decision.choice === undefined) {
		throw new Error(`approval for escalating to "${requestedMode}" was cancelled — nothing was executed`);
	}
	if (decision.choice === APPROVAL_DENY) {
		throw new Error(
			`the user rejected escalating this ${subject} to "${requestedMode}"; it stays denied, so stop and explain instead of working around it — do not retry with a different mode or a rewritten command${denialReasonSuffix(decision.reason)}`,
		);
	}
	if (decision.choice !== APPROVAL_ALLOW) {
		throw new Error(
			`sandbox escalation to "${requestedMode}" was not approved: the approval channel returned a response that is not one of the offered options ("${APPROVAL_DENY}" | "${APPROVAL_ALLOW}") — nothing was executed. Ask the user to run /permission ${requestedMode} and retry, or do the work inside the writable roots.`,
		);
	}
	return requestedMode as SandboxMode;
}
