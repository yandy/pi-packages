import { posix, win32 } from "node:path";

export type ToolStoragePlatform = "linux" | "darwin" | "win32";

/**
 * 路径 API 按**目标平台**选取，而不是按宿主：检测与落盘都要能在 Linux 上演练 win32 布局
 * （Spec 2026-11-27），所以这里是注入点而不是 `node:path` 默认导出。
 */
export function pathApi(platform: ToolStoragePlatform) {
	return platform === "win32" ? win32 : posix;
}

/**
 * 读一个环境变量名。win32 的环境变量名大小写不敏感，于是先精确匹配、再按小写比对回退；
 * 空串与缺失等价（Windows 上存在「已定义但为空」的变量，它不代表用户指定了路径）。
 */
export function envValue(env: NodeJS.ProcessEnv, platform: ToolStoragePlatform, name: string): string | undefined {
	let value = env[name];
	if (value === undefined && platform === "win32") {
		const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
		if (key !== undefined) value = env[key];
	}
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

/** 去重比较键：win32 的盘符与目录名拼写不敏感。 */
export function comparablePath(path: string, platform: ToolStoragePlatform): string {
	const normalized = pathApi(platform).normalize(path);
	return platform === "win32" ? normalized.toLowerCase() : normalized;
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
