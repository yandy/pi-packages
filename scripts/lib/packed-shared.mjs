/**
 * 校验 `pnpm pack --json` 的结果，确认 bundled 私有共享包真的进了 tarball、发布 manifest 没有
 * 把运行期依赖改坏。规则来自 docs/guides/pi-package-spec.md 的「Internal Library」与
 * docs/superpowers/specs/2026-12-01-private-workspace-shared-package-design.md §4。
 *
 * 这里只做纯数据校验（pack JSON + 源 manifest），不读文件系统、不启动进程：`pnpm pack` 成功、
 * 共享包被写进 tarball 是两个不同的事实，前者不蕴含后者，只有逐条检查 files 才能挡住
 * 「workspace 链接让开发树全绿、装出来的扩展 Cannot find module」。
 *
 * 为什么还要对照源 manifest 的运行时字段：接入共享包时最容易连带删掉 `optionalDependencies`
 * 或宿主 `peerDependencies`，而单测跑在 workspace 里，看不到发布 manifest 的变化。
 */

import { SHARED_PACKAGE } from "./shared-deps.mjs";

/** 共享包随 tarball 必须带上的两个文件：可解析的 manifest 与 `./model` 导出的实现。 */
const REQUIRED_SHARED_FILES = [
	`node_modules/${SHARED_PACKAGE}/package.json`,
	`node_modules/${SHARED_PACKAGE}/src/model.ts`,
];

/** 运行期依赖字段：pack 后必须与源 manifest 逐项一致。 */
const RUNTIME_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/** 扫描 `workspace:` 协议残留的字段（含 devDependencies：发布 manifest 不该带协议前缀）。 */
const PROTOCOL_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];

/**
 * 宿主注入的包：出现在 tarball 的 `node_modules` 里就会绕过 Pi 的模块映射，
 * 造成重复类与重复注册（见 packages.md「Declare dependencies」）。
 */
const HOST_PACKAGE_DIRS = [
	"node_modules/@earendil-works/",
	"node_modules/@mariozechner/",
	"node_modules/@sinclair/typebox/",
	"node_modules/typebox/",
];

/** pack JSON 的 `files` 只取路径字符串（npm 可能给出带 size 的对象）。 */
function packedFilePaths(packResult) {
	const files = packResult?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((entry) => {
		const path = typeof entry === "string" ? entry : entry?.path;
		return typeof path === "string" ? [path] : [];
	});
}

/** 读取一个依赖字段，缺省与非对象一律当成空表。 */
function dependencyMap(manifest, field) {
	const value = manifest?.[field];
	if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return value;
}

/** `bundleDependencies`（npm 也接受 `bundledDependencies` 别名）当前的条目列表。 */
function bundleList(manifest) {
	const list = manifest?.bundleDependencies ?? manifest?.bundledDependencies;
	return Array.isArray(list) ? list : [];
}

/** 稳定的依赖表文本，便于把差异写进一行错误信息。 */
function formatDependencies(map) {
	const entries = Object.entries(map).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	if (entries.length === 0) return "{}";
	return `{ ${entries.map(([name, range]) => `"${name}":"${range}"`).join(", ")} }`;
}

/**
 * 比较运行时依赖表，忽略共享包自身：它出现在普通 `dependencies` 里由专门的一条规则报告，
 * 不要让同一个根因产出两条信息。
 */
function sameRuntimeDependencies(expected, actual) {
	const normalize = (map) =>
		Object.fromEntries(Object.entries(map).filter(([name]) => name !== SHARED_PACKAGE));
	const left = normalize(expected);
	const right = normalize(actual);
	return formatDependencies(left) === formatDependencies(right);
}

/**
 * 返回 pack 结果的全部问题（空数组表示合规）。保持只读：不打印、不退出，便于测试与 CI 复用。
 *
 * @param {unknown} packResult `pnpm pack --json` 解析出的对象
 * @param {unknown} sourceManifest 消费方源 `package.json` 的对象
 * @returns {string[]} 每条问题一行
 */
export function validatePackedShared(packResult, sourceManifest) {
	const problems = [];
	const manifest = packResult?.manifest ?? {};
	const files = packedFilePaths(packResult);

	for (const required of REQUIRED_SHARED_FILES) {
		if (!files.includes(required)) {
			problems.push(
				`pack files 缺少 "${required}"：共享包没有随 tarball 分发，安装后的扩展会报 Cannot find module`,
			);
		}
	}

	const dependencies = dependencyMap(manifest, "dependencies");
	if (Object.hasOwn(dependencies, SHARED_PACKAGE)) {
		problems.push(
			`manifest.dependencies["${SHARED_PACKAGE}"] = "${dependencies[SHARED_PACKAGE]}"，` +
				`共享包只能是 bundleDependencies 里的 bundled dependency（写进普通 dependencies 会被 pnpm 拒绝，也不会进入 tarball）`,
		);
	}

	for (const field of PROTOCOL_FIELDS) {
		for (const [name, range] of Object.entries(dependencyMap(manifest, field))) {
			if (typeof range === "string" && range.startsWith("workspace:")) {
				problems.push(
					`manifest.${field}["${name}"] = "${range}"，发布 manifest 不得残留 "workspace:" 协议` +
						`（安装方无法解析该范围）`,
				);
			}
		}
	}

	if (!bundleList(manifest).includes(SHARED_PACKAGE)) {
		problems.push(
			`manifest 的 bundleDependencies 未包含 "${SHARED_PACKAGE}"：打包时不会带上共享包源码`,
		);
	}

	for (const path of files) {
		const hostDir = HOST_PACKAGE_DIRS.find((prefix) => path.startsWith(prefix));
		if (hostDir !== undefined) {
			problems.push(
				`pack files 打入了宿主注入包副本 "${path}"：${hostDir} 由 Pi 提供，随 tarball 分发会产生重复模块实例`,
			);
		}
	}

	for (const field of RUNTIME_DEPENDENCY_FIELDS) {
		const expected = dependencyMap(sourceManifest, field);
		const actual = dependencyMap(manifest, field);
		if (!sameRuntimeDependencies(expected, actual)) {
			problems.push(
				`manifest.${field} 与源 package.json 不一致：期望 ${formatDependencies(expected)}，` +
					`实际 ${formatDependencies(actual)}（发布 manifest 不得增删运行期依赖）`,
			);
		}
	}

	return problems;
}
