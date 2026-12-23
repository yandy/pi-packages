/**
 * 读取 `pnpm-workspace.yaml` 里检查脚本需要的两段内容：`packages` 列表与 `catalog` 的依赖名。
 *
 * 支持的写法覆盖本仓库会手写的全部形态：裸目录/包名、单双引号包裹、行尾注释、CRLF。
 * 任何解析不了的行都**报错退出**，不静默跳过——漏掉一个包会让 `check:host-deps` /
 * `check:license` / `check:dev-deps` 少检查一个包而不自知。
 *
 * 为什么不调 `pnpm` 命令：检查脚本要能在任何 node 环境跑，不该依赖 pnpm CLI 的输出格式。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PackageManifest {
	name?: string;
	version?: string;
	private?: boolean;
	license?: unknown;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	bundleDependencies?: unknown;
	bundledDependencies?: unknown;
	publishConfig?: unknown;
	pi?: {
		extensions?: unknown;
		skills?: unknown;
	};
	[key: string]: unknown;
}

export interface WorkspaceManifest {
	packages: string[];
	catalog: Record<string, string>;
}

export interface ReadWorkspaceManifestOptions {
	allowMissingWorkspaces?: boolean;
	/** 只校验并返回这个 workspace；省略或为 "." 时覆盖全部 workspace。 */
	target?: string;
}

/** 剥掉行尾注释（引号内的 `#` 不算注释）。 */
function stripComment(raw: string): string {
	let quote: string | null = null;
	for (let index = 0; index < raw.length; index++) {
		const char = raw[index];
		if (quote !== null) {
			if (char === quote) quote = null;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (char === "#" && (index === 0 || /\s/.test(raw[index - 1]))) return raw.slice(0, index);
	}
	return raw;
}

/** 去掉包裹的单双引号。 */
function unquote(raw: string): string {
	const value = raw.trim();
	const doubleQuoted = /^"(.*)"$/.exec(value);
	if (doubleQuoted !== null) return doubleQuoted[1];
	const singleQuoted = /^'(.*)'$/.exec(value);
	if (singleQuoted !== null) return singleQuoted[1];
	return value;
}

/** 解析出 `packages`（目录名或包名列表）与 `catalog`（依赖名 → 版本范围）。 */
export function readWorkspaceManifest(repoRoot: string, options: ReadWorkspaceManifestOptions = {}): WorkspaceManifest {
	const manifestPath = join(repoRoot, "pnpm-workspace.yaml");
	if (!existsSync(manifestPath)) {
		console.error(`找不到 ${manifestPath}（workspace 清单的唯一来源）`);
		process.exit(1);
	}

	const packages: string[] = [];
	const catalog: Record<string, string> = {};
	const lines = readFileSync(manifestPath, "utf8").split(/\r?\n/);
	let section: "packages" | "catalog" | null = null;

	for (const [index, line] of lines.entries()) {
		const where = `${manifestPath}:${index + 1}`;
		if (line.trim() === "" || /^\s*#/.test(line)) continue;

		const topLevel = /^([A-Za-z][\w-]*):\s*$/.exec(line);
		if (topLevel !== null) {
			if (!["packages", "catalog"].includes(topLevel[1])) {
				section = null;
				continue;
			}
			section = topLevel[1] as "packages" | "catalog";
			continue;
		}
		if (/^\S/.test(line)) {
			// 顶格但不是 `key:` 形式（例如单行 `catalog: {}` 或列表项写错缩进）
			console.error(`${where}: 无法解析的顶层内容：「${line}」`);
			process.exit(1);
		}
		if (section === null) continue;

		const body = stripComment(line).trim();
		if (body === "") continue;

		if (section === "packages") {
			const entry = /^-\s+(.+)$/.exec(body);
			if (entry === null || unquote(entry[1]) === "") {
				console.error(`${where}: packages 段只接受「- <目录名>」形式的条目，实际是：「${line}」`);
				process.exit(1);
			}
			packages.push(unquote(entry[1]));
			continue;
		}

		const entry = /^([^\s:][^:]*):\s*(.*)$/.exec(body);
		if (entry === null || unquote(entry[1]) === "" || entry[2].trim() === "") {
			console.error(`${where}: catalog 段只接受「<依赖名>: <版本范围>」形式的条目，实际是：「${line}」`);
			process.exit(1);
		}
		catalog[unquote(entry[1])] = unquote(entry[2]);
	}

	if (packages.length === 0) {
		console.error(`${manifestPath} 的 packages 段没有解析到任何目录`);
		process.exit(1);
	}
	for (const dir of packages) {
		if (options.target !== undefined && options.target !== "." && dir !== options.target) continue;
		if (!options.allowMissingWorkspaces && !existsSync(join(repoRoot, dir, "package.json"))) {
			console.error(`${dir}: pnpm-workspace.yaml 里列了它，但缺少 package.json`);
			process.exit(1);
		}
	}

	return { packages, catalog };
}

/** workspace 目录名列表（保持文件里的顺序），可按 target 收窄。 */
export function readWorkspaceDirs(repoRoot: string, options: ReadWorkspaceManifestOptions = {}): string[] {
	const dirs = readWorkspaceManifest(repoRoot, options).packages;
	if (options.target === undefined || options.target === ".") return dirs;
	return dirs.filter((dir) => dir === options.target);
}

/** catalog 里声明的依赖名（排序后）；读取 catalog 不需要校验各 workspace manifest。 */
export function readCatalogNames(repoRoot: string): string[] {
	return Object.keys(readWorkspaceManifest(repoRoot, { allowMissingWorkspaces: true }).catalog).sort();
}
