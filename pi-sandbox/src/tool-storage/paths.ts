import { hostFor } from "../host";

export type ToolStoragePlatform = "linux" | "darwin" | "win32";

/**
 * 路径 API 按**目标平台**选取，而不是按宿主：检测与落盘都要能在 Linux 上演练 win32 布局
 * （Spec 2026-11-27）。路径语义（分隔符、大小写、比较键、包含判定）统一来自宿主适配器。
 */
export function pathApi(platform: ToolStoragePlatform) {
	return hostFor(platform).paths.impl;
}

/**
 * 读一个环境变量名。变量名大小写是否敏感由宿主适配器决定；空串与缺失等价
 * （Windows 上存在「已定义但为空」的变量，它不代表用户指定了路径）。
 */
export function envValue(env: NodeJS.ProcessEnv, platform: ToolStoragePlatform, name: string): string | undefined {
	const value = hostFor(platform).envValue(env, name);
	return value === undefined || value.length === 0 ? undefined : value;
}

/** 绝对路径形式的环境变量根：相对路径（含 `~`）对缓存目录没有意义，按未设置处理。 */
export function absoluteEnvRoot(
	env: NodeJS.ProcessEnv,
	platform: ToolStoragePlatform,
	name: string,
): string | undefined {
	const value = envValue(env, platform, name);
	if (value === undefined) return undefined;
	const path = pathApi(platform);
	return path.isAbsolute(value) ? path.normalize(value) : undefined;
}

/** 去重比较键（规范化、大小写按平台约定折叠）。 */
export function comparablePath(path: string, platform: ToolStoragePlatform): string {
	return hostFor(platform).paths.key(path);
}

/** child 与 root 相同，或位于 root 之下（分隔符边界）。 */
export function isSameOrUnder(child: string, root: string, platform: ToolStoragePlatform): boolean {
	return hostFor(platform).paths.isSameOrUnder(child, root);
}

/** 规范化（不解析符号链接）后去重，保序。 */
export function dedupePaths(paths: readonly string[], platform: ToolStoragePlatform): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const path of paths) {
		const normalized = pathApi(platform).normalize(path);
		const key = comparablePath(normalized, platform);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(normalized);
	}
	return result;
}
