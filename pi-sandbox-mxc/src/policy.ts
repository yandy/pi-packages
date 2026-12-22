import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";

/** 文件效果策略三档。read-only 是底线：任何提权都不以它为目标。 */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type ConfinedSandboxMode = Exclude<SandboxMode, "danger-full-access">;

export const SANDBOX_MODES: readonly SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];

export function isSandboxMode(value: unknown): value is SandboxMode {
	return typeof value === "string" && (SANDBOX_MODES as readonly string[]).includes(value);
}

/**
 * 写目标的 canonical 化：按文件系统顺序解析原始路径中的 symlink 与 `..`，并保留缺失尾部。
 * 不能先 `resolve()` 折叠 `..`：POSIX 会先进入 `link`，再处理 `link/..`，提前折叠会让
 * 检查落点与实际写入不同。相对路径只拼接 cwd，不预先规范化；现有前缀直接交给 realpath，
 * 缺失写目标则逐级剥离末段，解析最深已存在祖先后拼回尾部。
 * realpath 失败处先 lstat 区分“悬空 symlink”与“真缺失”——悬空 symlink 必须继续跟随
 * （readlink，相对目标对 dirname 原始拼接），否则内核写入时仍会跟随 symlink 逃逸；
 * ELOOP 守卫 40 次后回退词法拼写（此时内核写入同样 ELOOP，检查与落点无分歧）。
 */
export function canonicalizeTarget(path: string): string {
	let current = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
	const tail: string[] = [];
	let symlinkGuard = 0;
	for (;;) {
		try {
			const real = realpathSync.native(current);
			return tail.length === 0 ? real : join(real, ...tail.reverse());
		} catch {
			let lst: Stats | undefined;
			try {
				lst = lstatSync(current);
			} catch {
				lst = undefined;
			}
			if (lst?.isSymbolicLink()) {
				if (++symlinkGuard > 40) return resolvePath(path);
				const linkTarget = readlinkSync(current);
				current = isAbsolute(linkTarget) ? linkTarget : `${dirname(current)}${sep}${linkTarget}`;
				continue;
			}
			const parent = dirname(current);
			if (parent === current) return resolvePath(path);
			tail.push(basename(current));
			current = parent;
		}
	}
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
