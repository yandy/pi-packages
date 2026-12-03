import { realpathSync } from "node:fs";

/**
 * 文件效果策略三档（spec §4）。read-only 是底线：任何提权都不以它为目标。
 */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type ConfinedSandboxMode = Exclude<SandboxMode, "danger-full-access">;

export const SANDBOX_MODES: readonly SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];

export function isSandboxMode(value: unknown): value is SandboxMode {
	return typeof value === "string" && (SANDBOX_MODES as readonly string[]).includes(value);
}

/**
 * win32 平台链（spec §3）是否以 windows-acl 为唯一候选：宿在 win32 且未配置自定义 runnerCommand。
 * 两侧额外根能力表的判定输入之一：自定义 runner 由配置者自己负责，不再受 windows-acl 授予面约束。
 */
export function isWindowsAclPlatformChain(
	platform: string,
	runnerCommand: readonly string[] | null | undefined,
): boolean {
	return platform === "win32" && (runnerCommand?.length ?? 0) === 0;
}

/**
 * 把授予根解析到强制层实际比较的路径（symlink 已解）；解析失败保留原拼写——
 * 不存在的根匹配不到任何路径，是保守结果（与 deepseek roots.ts 一致）。
 */
export function canonicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/** canonicalPath + 去重（保序）；调用方（confine）用它把注入根规范一次。 */
export function canonicalRoots(paths: readonly string[]): string[] {
	return [...new Set(paths.map(canonicalPath))];
}

/**
 * workspace-write = workspace + 会话 temp 根（每会话一个的私有目录，spec 2026-12-02 §2）
 * + extraRoots（配置来源：extraWritableDirs 与内置工具存储）（canonical、去重）；
 * read-only / danger-full-access 为空（temp 根与 extraRoots 都不适用于它们）。
 * seatbelt profile 与 fs 围栏共用此推导，防止语义漂移（spec 2026-09-29 §4）。tempRoot 必须由
 * 调用方显式传入：没有「缺省宿主 temp」，宿主的 /tmp、$TMPDIR、%TEMP% 一律不被授予。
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

/**
 * 每次工具调用解析生效模式：进程级 /permission 覆盖 > 配置默认。
 * （已批准的 escalation 只作用于单次调用，在 tools 层单独处理，spec §4。）
 */
export function resolveEffectiveMode(userOverride: SandboxMode | null, configDefault: SandboxMode): SandboxMode {
	return userOverride ?? configDefault;
}
