/**
 * 校验各 workspace 对私有共享包 `@yandy0725/pi-shared` 的声明是否符合
 * docs/guides/pi-package-spec.md 的「Internal Library 依赖对」：
 *
 * - 源码引用 `@yandy0725/pi-shared`（含任意子路径，静态 / 动态 import 与 require）的**公开包**
 *   必须同时声明 `devDependencies` 的 `"workspace:*"` 与 `bundleDependencies` 中的同名条目。
 *   只写前者时安装后的扩展解析不到模块（`Cannot find module`），只写后者时打包阶段拿不到
 *   workspace 源码；
 * - 已声明共享 devDependency（或已列入 bundleDependencies）的公开包，即使当前没有 import，
 *   也按同一对规则检查：漏一项就是坏包，只是要等下次有人 import 才炸；
 * - 任何 workspace 都不得把共享包放进普通 `dependencies`：pnpm 会以
 *   `ERR_PNPM_PRIVATE_WORKSPACE_DEPENDENCY` 拒绝公开包依赖私有 workspace 包，
 *   即便安装成功也不会进入 tarball；
 * - 私有 workspace 不发布、没有 tarball，因此不要求 bundleDependencies 配对。
 *
 * 为什么这些检查不能只靠 pnpm 与单元测试：workspace 链接让开发、测试、typecheck 全部正常，
 * 缺 `bundleDependencies` 只有装出来的 tarball 才会暴露；而 `dependencies` 的违规在
 * 私有→公开边界上也可能先被 pnpm 静默接受（例如消费方同样是私有包时）。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readWorkspaceDirs } from "./workspaces.mjs";

/** 私有共享包的包名（目录 `pi-shared`）。 */
export const SHARED_PACKAGE = "@yandy0725/pi-shared";

/** 共享包在消费方 `devDependencies` 里的唯一合法范围。 */
const SHARED_DEV_RANGE = "workspace:*";

const SOURCE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** 与 `scripts/check-host-deps.mjs` 相同的三类引用写法（静态、动态 import、require）。 */
const IMPORT_PATTERNS = [
	/\bfrom\s*["']([^"']+)["']/g,
	/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
	/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

/** 收集 workspace 中参与构建/运行的源码文件（`index.ts` + `src/` 递归）。 */
function collectSourceFiles(workspaceDir) {
	const files = [];
	const indexPath = join(workspaceDir, "index.ts");
	if (existsSync(indexPath)) files.push(indexPath);
	const srcDir = join(workspaceDir, "src");
	if (!existsSync(srcDir)) return files;
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (SOURCE_EXTENSIONS.test(entry.name)) files.push(full);
		}
	};
	walk(srcDir);
	return files;
}

/** 源码中是否引用了共享包（包根或任意子路径）。`import type` 也算：它同样要能解析到打包副本。 */
function importsSharedPackage(files) {
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		for (const pattern of IMPORT_PATTERNS) {
			for (const match of source.matchAll(pattern)) {
				const specifier = match[1];
				if (specifier === SHARED_PACKAGE || specifier.startsWith(`${SHARED_PACKAGE}/`)) return true;
			}
		}
	}
	return false;
}

/** `bundleDependencies`（npm 也接受 `bundledDependencies` 别名）当前的条目列表。 */
function readBundleList(pkg) {
	const list = pkg.bundleDependencies ?? pkg.bundledDependencies;
	return Array.isArray(list) ? list : [];
}

/**
 * 扫描 `repoRoot` 下所有 workspace，返回共享包声明问题（空数组表示全部合规）。
 *
 * @param {string} repoRoot 仓库根目录（绝对路径）
 * @returns {string[]} 每条问题一行，供 CLI 逐行打印
 */
export function checkSharedDeps(repoRoot) {
	const problems = [];

	for (const workspace of readWorkspaceDirs(repoRoot)) {
		const workspaceDir = join(repoRoot, workspace);
		if (!existsSync(workspaceDir)) continue;
		let pkg;
		try {
			pkg = JSON.parse(readFileSync(join(workspaceDir, "package.json"), "utf8"));
		} catch (error) {
			problems.push(`${workspace}: 无法读取或解析 package.json：${error.message}`);
			continue;
		}

		const label = pkg.name ?? workspace;
		const runtimeRange = (pkg.dependencies ?? {})[SHARED_PACKAGE];
		if (runtimeRange !== undefined) {
			problems.push(
				`${label}: dependencies["${SHARED_PACKAGE}"] = "${runtimeRange}"，共享包只能声明在 devDependencies 的 ` +
					`"${SHARED_DEV_RANGE}" 并列入 bundleDependencies（写进 dependencies 会被 pnpm 拒绝，也不会进入 tarball）`,
			);
		}

		// 私有 workspace 不发布，没有 tarball 可打包，配对规则只约束公开包。
		if (pkg.private === true) continue;

		const declaredRange = (pkg.devDependencies ?? {})[SHARED_PACKAGE];
		const bundled = readBundleList(pkg).includes(SHARED_PACKAGE);
		const sharedImport = importsSharedPackage(collectSourceFiles(workspaceDir));

		if (declaredRange === undefined) {
			if (sharedImport) {
				problems.push(
					`${label}: 源码 import 了 "${SHARED_PACKAGE}/*"，但缺少 devDependencies["${SHARED_PACKAGE}"]` +
						`（应为 "${SHARED_DEV_RANGE}"）`,
				);
			} else if (bundled) {
				problems.push(
					`${label}: bundleDependencies 含 "${SHARED_PACKAGE}"，但缺少 devDependencies["${SHARED_PACKAGE}"]` +
						`（应为 "${SHARED_DEV_RANGE}"，否则打包阶段拿不到 workspace 源码）`,
				);
			}
		} else if (declaredRange !== SHARED_DEV_RANGE) {
			problems.push(
				`${label}: devDependencies["${SHARED_PACKAGE}"] = "${declaredRange}"，应为 "${SHARED_DEV_RANGE}"` +
					"（共享包随消费方发版，不接受其它范围）",
			);
		}

		if (!bundled && (sharedImport || declaredRange !== undefined)) {
			problems.push(
				`${label}: bundleDependencies 未包含 "${SHARED_PACKAGE}"` +
					`${sharedImport ? "（源码 import 了它）" : ""}，安装后的扩展会报 Cannot find module`,
			);
		}
	}

	return problems;
}
