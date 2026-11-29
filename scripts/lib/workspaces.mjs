/**
 * 读取 `pnpm-workspace.yaml` 的 `packages` 列表。
 *
 * 只支持本仓库实际使用的形态：`packages:` 之后每行一个 `- <目录名>` 的显式目录列表
 * （不用 glob，新增包就是在这里加一行）。解析不到、目录里没有 `package.json`、
 * 或文件不存在时都以非零码退出——检查脚本宁可报错，也不要静默跳过检查。
 *
 * 为什么不用 `pnpm ls` 之类的命令：检查脚本要能在任何 node 环境跑（含 CI 的最小步骤），
 * 不该依赖 pnpm CLI 的输出格式。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @param {string} repoRoot 仓库根目录（绝对路径）
 * @returns {string[]} workspace 目录名列表（相对仓库根，保持文件里的顺序）
 */
export function readWorkspaceDirs(repoRoot) {
	const manifestPath = join(repoRoot, "pnpm-workspace.yaml");
	if (!existsSync(manifestPath)) {
		console.error(`找不到 ${manifestPath}（workspace 清单的唯一来源）`);
		process.exit(1);
	}

	const dirs = [];
	let inPackages = false;
	for (const line of readFileSync(manifestPath, "utf8").split(/\r?\n/)) {
		if (/^packages:\s*$/.test(line)) {
			inPackages = true;
			continue;
		}
		if (!inPackages) continue;
		// 顶格的下一行是下一个顶层键，packages 段到此结束。
		if (/^\S/.test(line)) break;
		const match = /^\s+-\s+(\S+)\s*$/.exec(line);
		if (match !== null) dirs.push(match[1]);
	}

	if (dirs.length === 0) {
		console.error(`${manifestPath} 的 packages 段没有解析到任何目录`);
		process.exit(1);
	}

	for (const dir of dirs) {
		if (!existsSync(join(repoRoot, dir, "package.json"))) {
			console.error(`${dir}: pnpm-workspace.yaml 里列了它，但缺少 package.json`);
			process.exit(1);
		}
	}

	return dirs;
}
