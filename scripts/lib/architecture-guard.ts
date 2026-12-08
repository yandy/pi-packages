/**
 * 架构守卫：通用层不得持有操作系统知识。
 *
 * 平台事实（`process.platform` / `process.arch`、平台名比较、`node:path` 的平台专用实现）
 * 只能出现在宿主适配器与后端定义里；其余源码（入口文件 + 源码目录）一律按通用层检查。
 * 为什么不能只靠代码评审：通用层里每多一处 `=== "win32"` 都是一条平台分支，它绕过适配器后
 * 测试从开发机跑不出来，只能在另一个系统上炸。
 *
 * 检查项与 `pi-sandbox` 原先的包内扫描一致，另外允许各包声明自己不得比较的机制名
 * （例如 `windows-toast`、`bwrap`）：机制名不是平台名，但同样属于平台知识。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { SOURCE_EXTENSIONS } from "./source-scan.ts";

/** 守卫的输入。所有路径缺省值都相对 `packageDir`。 */
export interface ArchitectureGuardOptions {
	/** 包目录的绝对路径 */
	packageDir: string;
	/** 参与扫描的入口文件，相对包目录；缺省 "index.ts"，不存在则跳过 */
	entry?: string;
	/** 源码目录，相对包目录；缺省 "src" */
	sourceDir?: string;
	/** 允许出现平台判断的路径，相对包目录，正斜杠；等于它或位于其之下 */
	adapterPaths?: readonly string[];
	/** 通用层不得与之比较的机制名 */
	mechanismNames?: readonly string[];
}

/** 一条违规：`file` 相对包目录的上一级、一律正斜杠，`rule` 命中规则的名字。 */
export interface ArchitectureViolation {
	readonly file: string;
	readonly rule: string;
}

/** 平台名：任何一层都不得拿源码里的字符串与它们做比较。 */
const PLATFORM_NAMES = ["win32", "linux", "darwin"] as const;

/** 直接 import `node:path` 的平台专用实现等于绕过适配器。 */
const PATH_IMPORT = /\bimport \{[^}]*\b(?:win32|posix)\b[^}]*\} from "node:path"/u;

/** 正则元字符，机制名来自调用方，拼进 alternation 前必须转义。 */
const REGEX_SPECIAL = "\\^$.*+?()[]{}|";

function escapeRegex(name: string): string {
	return [...name].map((char) => (REGEX_SPECIAL.includes(char) ? `\\${char}` : char)).join("");
}

/** 平台名与机制名合并成一个 alternation，覆盖 `x === "name"` 与 `"name" !== x` 两种写法。 */
function platformOrMechanism(mechanismNames: readonly string[]): RegExp {
	const names = [...PLATFORM_NAMES, ...mechanismNames].map(escapeRegex).join("|");
	return new RegExp(`(?:===|!==)\\s*"(?:${names})"|"(?:${names})"\\s*(?:===|!==)`, "u");
}

/** 源码目录下的源文件：扩展名清单与 `source-scan.ts` 共用，`node_modules` 不参与扫描。 */
function sourceFilesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules") return [];
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFilesUnder(path);
		return SOURCE_EXTENSIONS.test(entry.name) ? [path] : [];
	});
}

/** 仓库相对路径，一律正斜杠：Windows 上 `relative()` 产出反斜杠，目录前缀与断言都会错位。 */
function relativeToParent(packageDir: string, file: string): string {
	return relative(dirname(resolve(packageDir)), file).replaceAll("\\", "/");
}

/** 通用层源文件：入口文件（缺省 index.ts，不存在则跳过）加源码目录下全部源文件，每个文件只算一次，再去掉适配器路径。 */
function genericSourceFiles(options: ArchitectureGuardOptions): string[] {
	const packageDir = resolve(options.packageDir);
	const entry = join(packageDir, options.entry ?? "index.ts");
	const sourceDir = join(packageDir, options.sourceDir ?? "src");
	const adapterPaths = options.adapterPaths ?? [];
	// 入口文件可以位于源码目录里（例如 `entry: "src/index.ts"`）：去重，否则同一文件会被检查两次。
	const files = [...new Set([entry, ...(existsSync(sourceDir) ? sourceFilesUnder(sourceDir) : [])])];
	return files.filter((file) => {
		if (!existsSync(file)) return false;
		const path = relative(packageDir, file).replaceAll("\\", "/");
		return !adapterPaths.some((adapter) => path === adapter || path.startsWith(`${adapter}/`));
	});
}

interface GenericSource {
	readonly file: string;
	readonly source: string;
}

/** 读入通用层源码，按 `file` 排序：逐文件检查时结果顺序稳定，跨平台一致。 */
function genericSources(options: ArchitectureGuardOptions): GenericSource[] {
	return genericSourceFiles(options)
		.map((file) => ({ file: relativeToParent(options.packageDir, file), source: readFileSync(file, "utf8") }))
		.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** 参与扫描的源文件路径，相对包目录的上一级，正斜杠。 */
export function listGenericSources(options: ArchitectureGuardOptions): string[] {
	return genericSources(options).map(({ file }) => file);
}

/** 扫描通用层的平台分支。空数组表示干净；没有任何源文件可扫时返回一条 `"no source files scanned"`。 */
export function scanPlatformBranching(options: ArchitectureGuardOptions): ArchitectureViolation[] {
	const sources = genericSources(options);
	if (sources.length === 0) {
		return [{ file: relativeToParent(options.packageDir, resolve(options.packageDir)), rule: "no source files scanned" }];
	}

	const checks: ReadonlyArray<readonly [string, RegExp]> = [
		["process.platform", /\bprocess\.platform\b/u],
		["process.arch", /\bprocess\.arch\b/u],
		["platform or mechanism comparison", platformOrMechanism(options.mechanismNames ?? [])],
		["platform-specific node:path import", PATH_IMPORT],
	];

	const violations: ArchitectureViolation[] = [];
	for (const { file, source } of sources) {
		for (const [rule, pattern] of checks) {
			if (pattern.test(source)) violations.push({ file, rule });
		}
	}
	return violations;
}
