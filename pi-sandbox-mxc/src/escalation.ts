import type { SandboxMode } from "./policy";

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
	return `[sandbox: escalation available — this is pi's project configuration directory, which stays read-only in workspace-write even through extra writable roots; retry this exact ${subject} once with sandbox_permissions (danger-full-access) + justification; the approval prompt asks the user]`;
}
