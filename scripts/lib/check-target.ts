import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { readWorkspaceManifest } from "./workspaces.ts";

/**
 * 把 `--target` 解析成 workspace 目录；`.` 表示根 target 的全仓模式。
 * 省略参数时不依赖 cwd，始终保持根脚本原有的全仓语义。
 */
export function resolveCheckTarget(repoRoot: string, cwd: string, rawTarget: string | undefined): string {
	if (rawTarget === undefined) return ".";

	const root = resolve(repoRoot);
	const absolute = resolve(cwd, rawTarget);
	const relativePath = relative(root, absolute);
	if (
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		throw new Error(`target 必须位于仓库内：${rawTarget}`);
	}
	if (relativePath === "") return ".";

	const target = relativePath.split(sep).join("/");
	const packages = readWorkspaceManifest(root, { allowMissingWorkspaces: true }).packages;
	if (!packages.includes(target)) {
		throw new Error(`未知 target：${target}（必须是 pnpm-workspace.yaml 中的 workspace 目录）`);
	}
	if (!existsSync(resolve(root, target, "package.json"))) {
		throw new Error(`target 缺少 package.json：${target}`);
	}
	return target;
}
