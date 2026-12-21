import { realpathSync } from "node:fs";

/** 文件效果策略三档。read-only 是底线：任何提权都不以它为目标。 */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type ConfinedSandboxMode = Exclude<SandboxMode, "danger-full-access">;

export const SANDBOX_MODES: readonly SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];

export function isSandboxMode(value: unknown): value is SandboxMode {
	return typeof value === "string" && (SANDBOX_MODES as readonly string[]).includes(value);
}

/**
 * 把授予根解析到强制层实际比较的路径（symlink 已解）；解析失败保留原拼写——
 * 不存在的根匹配不到任何路径，是保守结果。
 */
export function canonicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/** canonicalPath + 去重（保序）；调用方用它把注入根规范一次。 */
export function canonicalRoots(paths: readonly string[]): string[] {
	return [...new Set(paths.map(canonicalPath))];
}

/**
 * workspace-write = workspace + 显式传入的会话 temp 根 + extraRoots（canonical、去重）；
 * read-only / danger-full-access 为空。tempRoot 必须由调用方显式传入：宿主的 /tmp、$TMPDIR、
 * %TEMP% 本身一律不被授予。MXC request policy 与进程内 fs 围栏共用此推导，防止语义漂移。
 */
export function writableRoots(
	mode: SandboxMode,
	workspaceRoot: string,
	tempRoot: string,
	extraRoots: readonly string[] = [],
): string[] {
	if (mode !== "workspace-write") return [];
	return [...new Set([workspaceRoot, tempRoot, ...extraRoots].map(canonicalPath))];
}

/** 每次工具调用解析生效模式：进程级 /permission 覆盖 > 配置默认。 */
export function resolveEffectiveMode(userOverride: SandboxMode | null, configDefault: SandboxMode): SandboxMode {
	return userOverride ?? configDefault;
}
