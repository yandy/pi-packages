/**
 * 校验 `pnpm pack --json` 的结果，确认 bundled 私有共享包真的进了 tarball、发布 manifest 没有
 * 把运行期依赖改坏。规则来自 docs/guides/pi-package-spec.md 的「Internal Library」与
 * docs/superpowers/specs/2026-12-01-private-workspace-shared-package-design.md §4。
 *
 * 这里只做纯数据校验（pack JSON + 源 manifest + 安装探针输出），不读文件系统、不启动进程：
 * `pnpm pack` 成功、共享包被写进 tarball 是两个不同的事实，前者不蕴含后者，只有逐条检查 files
 * 才能挡住「workspace 链接让开发树全绿、装出来的扩展 Cannot find module」。
 *
 * 为什么还要对照源 manifest 的运行时字段：接入共享包时最容易连带删掉 `optionalDependencies`
 * 或宿主 `peerDependencies`，而单测跑在 workspace 里，看不到发布 manifest 的变化。
 */

import { posix, win32 } from "node:path";

import { SHARED_PACKAGE } from "./shared-deps.ts";

export interface PackResult {
	filename?: unknown;
	files?: unknown;
	manifest?: unknown;
	[key: string]: unknown;
}

/** 共享包随 tarball 必须带上的 manifest：`exports` 派生的文件都相对它解析。 */
const SHARED_MANIFEST_FILE = `node_modules/${SHARED_PACKAGE}/package.json`;

/** 一条 `exports` 子路径：键用于错误信息，目标用于定位 tarball 内的文件。 */
interface SharedExport {
	key: string;
	/** 相对共享包根的正斜杠路径（已去掉 `./` 前缀）。 */
	file: string;
}

/** 仅接受非根、`./` 前缀的显式子路径；通配、反斜杠和无效路径段都不受支持。 */
function isExplicitSubpath(value: string): boolean {
	if (!value.startsWith("./") || value.includes("*") || value.includes("\\")) return false;
	const segments = value.slice(2).split("/");
	return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** 把一个导出目标标准化为包内相对路径；非显式子路径返回 `undefined`。 */
function exportFilePath(target: string): string | undefined {
	return isExplicitSubpath(target) ? target.slice(2) : undefined;
}

/**
 * 从共享 manifest 的 `exports` 派生 tarball 里必须存在的文件。
 *
 * 硬编码导出清单会在新增子路径时失效：漏打包的文件只有装出来的包才会暴露，所以必需文件必须由
 * `exports` 派生。key 与 target 都仅支持非根、`./` 前缀的显式子路径；通配符、反斜杠和空/`.`/`..`
 * 段直接拒绝。非字符串目标（条件对象/数组）无法派生出具体文件，也作为问题报出，不静默跳过。
 */
function sharedExports(sharedManifest: unknown): { exports: SharedExport[]; problems: string[] } {
	const problems: string[] = [];
	const exportsList: SharedExport[] = [];
	const exportsMap = (sharedManifest as { exports?: unknown } | null | undefined)?.exports;

	if (exportsMap === undefined) {
		problems.push("共享 manifest 缺少 exports：无法校验 tarball 里的共享导出文件");
		return { exports: exportsList, problems };
	}
	if (exportsMap === null || typeof exportsMap !== "object" || Array.isArray(exportsMap)) {
		problems.push(`共享 manifest 的 exports 不是子路径映射对象（${JSON.stringify(exportsMap)}）：无法校验导出目标`);
		return { exports: exportsList, problems };
	}

	for (const [key, target] of Object.entries(exportsMap as Record<string, unknown>)) {
		const validKey = isExplicitSubpath(key);
		if (!validKey) {
			problems.push(
				`共享 manifest 的 exports key ${JSON.stringify(key)} 不是显式子路径` +
					`（仅支持非根 "./" 子路径，不得含 "*"、反斜杠或空/"."/".." 段）`,
			);
		}
		if (typeof target !== "string") {
			problems.push(
				`共享 manifest 的 exports["${key}"] 不是字符串目标（${JSON.stringify(target)}）：` +
					"条件/数组形式不受支持，无法据此校验 tarball 里的导出文件",
			);
			continue;
		}
		const file = exportFilePath(target);
		if (file === undefined) {
			problems.push(
				`共享 manifest 的 exports["${key}"] = "${target}" 不是包内相对路径` +
					`（仅支持非根 "./" 显式子路径，不得含 "*"、反斜杠或空/"."/".." 段）`,
			);
			continue;
		}
		if (validKey) exportsList.push({ key, file });
	}

	if (exportsList.length === 0 && problems.length === 0) {
		problems.push("共享 manifest 的 exports 没有任何字符串目标：无法校验 tarball 里的共享导出文件");
	}
	return { exports: exportsList, problems };
}

/**
 * 运行期依赖字段：pack 后必须与源 manifest 逐项一致，且都不得出现共享包。
 *
 * `optionalDependencies` / `peerDependencies` 同属运行期依赖：把私有共享包写进去，安装方要额外
 * 去 registry 解析一个永远不发布的包名，peer 形式在消费方宿主里也解析不到 tarball 内的副本。
 */
const RUNTIME_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/**
 * 构造真实 tarball 的安装 spec，同时保留 pi 定位安装目录所需的包名。
 *
 * 使用原生绝对路径而非 file URL：路径中的 `~`、空格与非 ASCII 字符都原样交给 npm，避免 URL
 * percent-encoding 被 npm 当成文件名字面量。反斜杠与盘符也不改写，由 Windows 原生解析。
 */
export function buildPackedInstallSpec(packageName: string, tarballPath: string): string {
	return `npm:${packageName}@file:${tarballPath}`;
}

/** 扫描 `workspace:` 协议残留的字段（含 devDependencies：发布 manifest 不该带协议前缀）。 */
const PROTOCOL_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];

/**
 * 宿主注入的包：出现在 tarball 的 `node_modules` 里就会绕过 Pi 的模块映射，
 * 造成重复类与重复注册（见 packages.md「Declare dependencies」）。
 */
const HOST_PACKAGE_DIRS = ["@earendil-works/", "@mariozechner/", "@sinclair/typebox/", "typebox/"];

/**
 * 找出 `path` 里第一个宿主包副本目录，返回形如 `node_modules/typebox` 的定位串。
 *
 * 按**任意层级**的 `node_modules` 判定：顶层前缀匹配会漏掉
 * `node_modules/some-dep/node_modules/@earendil-works/pi-ai/package.json` 这类嵌套副本，
 * 而嵌套副本同样是重复模块实例（pnpm 的 `.pnpm/…/node_modules/…` 布局也落在这条规则里）。
 */
function hostPackageCopy(path: string): string | undefined {
	const segments = path.split("/");
	for (let index = 0; index < segments.length; index += 1) {
		if (segments[index] !== "node_modules") continue;
		const rest = segments.slice(index + 1).join("/");
		const dir = HOST_PACKAGE_DIRS.find((candidate) => rest.startsWith(candidate));
		if (dir !== undefined) return `node_modules/${dir.replace(/\/$/, "")}`;
	}
	return undefined;
}

/** pack JSON 的 `files` 只取路径字符串（npm 可能给出带 size 的对象）。 */
function packedFilePaths(packResult: unknown): string[] {
	const files = (packResult as PackResult | null | undefined)?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((entry: unknown) => {
		const path = typeof entry === "string" ? entry : (entry as { path?: unknown } | null | undefined)?.path;
		return typeof path === "string" ? [path] : [];
	});
}

/** 读取一个依赖字段，缺省与非对象一律当成空表。 */
function dependencyMap(manifest: unknown, field: string): Record<string, unknown> {
	const value = (manifest as Record<string, unknown> | null | undefined)?.[field];
	if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

/** `bundleDependencies`（npm 也接受 `bundledDependencies` 别名）当前的条目列表。 */
function bundleList(manifest: unknown): unknown[] {
	const value = manifest as Record<string, unknown> | null | undefined;
	const list = value?.bundleDependencies ?? value?.bundledDependencies;
	return Array.isArray(list) ? list : [];
}

/** 稳定的依赖表文本，便于把差异写进一行错误信息。 */
function formatDependencies(map: Record<string, unknown>): string {
	const entries = Object.entries(map).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	if (entries.length === 0) return "{}";
	return `{ ${entries.map(([name, range]) => `"${name}":"${range}"`).join(", ")} }`;
}

/** 返回 pack 结果的全部问题（空数组表示合规）。保持只读：不打印、不退出，便于测试与 CI 复用。 */
export function validatePackedShared(packResult: unknown, sourceManifest: unknown, sharedManifest: unknown): string[] {
	const problems: string[] = [];
	const manifest = (packResult as PackResult | null | undefined)?.manifest ?? {};
	const files = packedFilePaths(packResult);

	const { exports: sharedExportsList, problems: exportProblems } = sharedExports(sharedManifest);
	problems.push(...exportProblems);

	if (!files.includes(SHARED_MANIFEST_FILE)) {
		problems.push(
			`pack files 缺少 "${SHARED_MANIFEST_FILE}"：共享包没有随 tarball 分发，安装后的扩展会报 Cannot find module`,
		);
	}
	for (const entry of sharedExportsList) {
		const required = `node_modules/${SHARED_PACKAGE}/${entry.file}`;
		if (files.includes(required)) continue;
		problems.push(
			`pack files 缺少 "${required}"：共享包 exports["${entry.key}"] 指向的文件没有随 tarball 分发，` +
				"安装后的扩展会报 Cannot find module",
		);
	}

	// 三个运行期依赖字段都只允许出现在 bundleDependencies 里。
	// 共享包混进其中任一字段时，后面的源/发布对照跳过该字段（同一根因不重复报）。
	const sharedInRuntimeField = new Set<string>();
	for (const field of RUNTIME_DEPENDENCY_FIELDS) {
		const map = dependencyMap(manifest, field);
		if (!Object.hasOwn(map, SHARED_PACKAGE)) continue;
		sharedInRuntimeField.add(field);
		const reason =
			field === "dependencies"
				? "写进普通 dependencies 会被 pnpm 拒绝，也不会进入 tarball"
				: "可选/peer 形式同样要安装方解析一个永不发布的私有包名";
		problems.push(
			`manifest.${field}["${SHARED_PACKAGE}"] = "${map[SHARED_PACKAGE]}"，` +
				`共享包只能是 bundleDependencies 里的 bundled dependency（${reason}）`,
		);
	}

	for (const field of PROTOCOL_FIELDS) {
		for (const [name, range] of Object.entries(dependencyMap(manifest, field))) {
			if (typeof range === "string" && range.startsWith("workspace:")) {
				problems.push(
					`manifest.${field}["${name}"] = "${range}"，发布 manifest 不得残留 "workspace:" 协议` + `（安装方无法解析该范围）`,
				);
			}
		}
	}

	if (!bundleList(manifest).includes(SHARED_PACKAGE)) {
		problems.push(`manifest 的 bundleDependencies 未包含 "${SHARED_PACKAGE}"：打包时不会带上共享包源码`);
	}

	for (const path of files) {
		const copy = hostPackageCopy(path);
		if (copy !== undefined) {
			problems.push(`pack files 打入了宿主注入包副本 "${path}"：${copy} 由 Pi 提供，随 tarball 分发会产生重复模块实例`);
		}
	}

	for (const field of RUNTIME_DEPENDENCY_FIELDS) {
		// 共享包混进该字段已由上面的专门规则报告，这里只对剩余条目做精确对照，避免同一根因报两条。
		if (sharedInRuntimeField.has(field)) continue;
		const expected = dependencyMap(sourceManifest, field);
		const actual = dependencyMap(manifest, field);
		if (formatDependencies(expected) !== formatDependencies(actual)) {
			problems.push(
				`manifest.${field} 与源 package.json 不一致：期望 ${formatDependencies(expected)}，` +
					`实际 ${formatDependencies(actual)}（发布 manifest 不得增删运行期依赖）`,
			);
		}
	}

	return problems;
}

/**
 * `child` 是否位于 `parent` 目录内（含 `parent` 自身）。
 *
 * 按目标平台先 `resolve` 再 `relative`，因此 `..` 逃逸和不同 Windows 盘符不会被字符串前缀误接受。
 * Windows 比较大小写无关；POSIX 使用 posix API，反斜杠始终是文件名字面量而不是分隔符。
 */
function isInsideDir(parent: string, child: string, platform: NodeJS.Platform): boolean {
	const path = platform === "win32" ? win32 : posix;
	let resolvedParent = path.resolve(parent);
	let resolvedChild = path.resolve(child);
	if (platform === "win32") {
		resolvedParent = resolvedParent.toLowerCase();
		resolvedChild = resolvedChild.toLowerCase();
	}
	const relative = path.relative(resolvedParent, resolvedChild);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** 一条工具探针记录：工具名 + 注册该工具的扩展文件路径（`sourceInfo` 缺失时没有路径）。 */
interface ProbedTool {
	name: string;
	path?: string;
}

/**
 * 从工具探针输出里取出 `tools`：不是对象、不是数组、或条目没有可用的 `name` 都返回问题。
 *
 * `path` 不作结构性要求：宿主/内置工具（以及未来可能不带 `sourceInfo` 的 Pi 版本）没有来源路径，
 * 按条目一律报错会把健康的安装判红。缺路径只在它恰好是期望工具时才算问题，见 `validateToolProbe`。
 */
function probedTools(payload: unknown): { tools: ProbedTool[]; problems: string[] } {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
		return { tools: [], problems: [`工具探针输出不是对象：${JSON.stringify(payload)}`] };
	}
	const raw = (payload as { tools?: unknown }).tools;
	if (!Array.isArray(raw)) {
		return { tools: [], problems: [`工具探针输出缺少 tools 数组：${JSON.stringify(payload)}`] };
	}

	const tools: ProbedTool[] = [];
	const problems: string[] = [];
	raw.forEach((entry: unknown, index: number) => {
		const name = (entry as { name?: unknown } | null | undefined)?.name;
		if (typeof name !== "string" || name === "") {
			problems.push(`工具探针输出的第 ${index + 1} 项没有非空字符串 name：${JSON.stringify(entry)}`);
			return;
		}
		const path = (entry as { path?: unknown } | null | undefined)?.path;
		tools.push(typeof path === "string" && path !== "" ? { name, path } : { name });
	});
	return { tools, problems };
}

/**
 * 校验工具探针输出：每个期望工具都被注册，且来自隔离安装目录。
 *
 * Pi 1.5.0 RPC 没有 `get_tools`，纯工具包只能靠临时 probe 扩展在 `session_start` 里读
 * `pi.getAllTools()` 写盘；哪些工具算目标、安装目录在哪由调用方给定，本函数只做纯数据判定。
 * `platform` 显式传入才能在其他平台上单测 Windows 的大小写不敏感比较。
 */
export function validateToolProbe(
	payload: unknown,
	expectedTools: readonly string[],
	installDir: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const { tools, problems } = probedTools(payload);
	if (problems.length > 0) return problems;

	const names = tools.map((tool) => tool.name).join(", ");
	for (const expected of expectedTools) {
		const found = tools.find((tool) => tool.name === expected);
		if (found === undefined) {
			problems.push(
				`安装后的扩展没有注册工具 "${expected}"：tarball 里的工具实现没有被加载（当前工具：${names || "无"}）`,
			);
			continue;
		}
		if (found.path === undefined) {
			problems.push(
				`工具 "${expected}" 缺少来源路径：无法证明它由 ${installDir} 中的扩展注册` +
					"（probe 输出里该工具没有 sourceInfo.path）",
			);
			continue;
		}
		if (!isInsideDir(installDir, found.path, platform)) {
			problems.push(`工具 "${expected}" 来自安装包之外：${found.path}（期望位于 ${installDir}）`);
		}
	}
	return problems;
}
