/**
 * 校验各 workspace 的依赖声明是否符合 docs/guides/pi-package-spec.md 的「依赖管理」约定：
 *
 * - 根 `package.json` 与每个 Extension 包都必须声明四个共享 devDependencies，且值为 `"catalog:"`；
 * - 任何在 `pnpm-workspace.yaml` 的 `catalog` 里出现的依赖，包内都必须写 `"catalog:"`
 *   （写死字面版本会绕开「版本唯一来源」，pnpm 照常安装、不会有任何提示）；
 * - Pure Skills 包（`pi.skills` 非空且无 `pi.extensions`）不得声明这四个共享 devDependencies；
 * - Internal Library 包（`private: true` 且无 `pi` 字段，见 pi-shared）与 Extension 同样声明这四个，
 *   且不得声明 `publishConfig`；
 * - 其它 workspace 跳过（只提示，不算失败）。
 *
 * 为什么 isolated 布局替代不了这个脚本：pnpm 会把**仓库根**的 `node_modules/.bin` 也放进
 * 脚本的 PATH，所以某个包漏声明 `vitest` 时仍可能跑到根上的副本，本地和 CI 都不会红。
 *
 * 用法：node scripts/check.ts dev-deps
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readCatalogNames, readWorkspaceDirs } from "../lib/workspaces.ts";
import type { PackageManifest } from "../lib/workspaces.ts";

/** 规范要求所有 Extension 包声明、且版本由 catalog 统一的 devDependencies。 */
const SHARED_DEV_DEPS = ["@biomejs/biome", "typescript", "@types/node", "vitest"];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const readJson = (path: string): PackageManifest => {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
	} catch (error) {
		console.error(`无法解析 ${path}：${(error as Error).message}`);
		process.exit(1);
	}
};

export async function runDevDeps(_args: string[], target: string): Promise<number> {
	const problems: string[] = [];
	const catalogNames = new Set(readCatalogNames(repoRoot));

	/** 检查一个 manifest 里所有依赖段是否都把 catalog 内的依赖写成 `catalog:`。 */
	const checkCatalogUsage = (label: string, pkg: PackageManifest): void => {
		for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
			for (const [name, range] of Object.entries(pkg[field] ?? {})) {
				if (!catalogNames.has(name)) continue;
				// peerDependencies 另有宿主约定（typebox 系必须是 `*`），不参与 catalog 校验。
				if (field === "peerDependencies") continue;
				if (range !== "catalog:") {
					problems.push(
						`${label}: ${field}["${name}"] = "${range}"，而它已在 catalog 里声明；应写 "catalog:"（版本唯一来源是 pnpm-workspace.yaml）`,
					);
				}
			}
		}
	};

	const rootPkg = readJson(join(repoRoot, "package.json"));
	for (const dep of SHARED_DEV_DEPS) {
		const value = rootPkg.devDependencies?.[dep];
		if (value === undefined) problems.push(`根 package.json: 缺少 devDependencies["${dep}"]（应为 "catalog:"）`);
		else if (value !== "catalog:")
			problems.push(`根 package.json: devDependencies["${dep}"] = "${value}"，应为 "catalog:"`);
	}
	checkCatalogUsage("根 package.json", rootPkg);

	let extensionCount = 0;
	let pureSkillsCount = 0;
	let internalLibraryCount = 0;
	const unclassified: string[] = [];

	/** Extension / Internal Library 都要逐项声明的四个共享 devDependencies。 */
	const requireSharedDevDeps = (label: string, pkg: PackageManifest): void => {
		for (const dep of SHARED_DEV_DEPS) {
			const value = pkg.devDependencies?.[dep];
			if (value === undefined) problems.push(`${label}: 缺少 devDependencies["${dep}"]（应为 "catalog:"）`);
			else if (value !== "catalog:") problems.push(`${label}: devDependencies["${dep}"] = "${value}"，应为 "catalog:"`);
		}
	};

	for (const workspace of readWorkspaceDirs(repoRoot, { target })) {
		const pkg = readJson(join(repoRoot, workspace, "package.json"));
		const label = pkg.name ?? workspace;
		const isExtension = Array.isArray(pkg.pi?.extensions) && pkg.pi.extensions.length > 0;
		const isPureSkills = !isExtension && Array.isArray(pkg.pi?.skills) && pkg.pi.skills.length > 0;
		// Internal Library：私有、不是 Pi 扩展、不发布，只作为其它 workspace 的共享源码。
		const isInternalLibrary = !isExtension && !isPureSkills && pkg.private === true && pkg.pi === undefined;

		if (!isExtension && !isPureSkills && !isInternalLibrary) {
			unclassified.push(label);
			continue;
		}

		checkCatalogUsage(label, pkg);

		if (isPureSkills) {
			pureSkillsCount++;
			for (const dep of SHARED_DEV_DEPS) {
				if (pkg.devDependencies?.[dep] !== undefined) {
					problems.push(`${label}: Pure Skills 包不应声明 devDependencies["${dep}"]`);
				}
			}
			continue;
		}

		if (isInternalLibrary) {
			internalLibraryCount++;
			requireSharedDevDeps(label, pkg);
			if (pkg.publishConfig !== undefined) {
				problems.push(`${label}: Internal Library 不得声明 publishConfig（该字段只用于发布，而 Internal Library 不发布）`);
			}
			continue;
		}

		extensionCount++;
		requireSharedDevDeps(label, pkg);
	}

	if (problems.length > 0) {
		console.error("依赖声明一致性检查失败（规范：docs/guides/pi-package-spec.md）：");
		for (const problem of problems) console.error(`  - ${problem}`);
		console.error(`\n共 ${problems.length} 项问题。修复后在仓库根运行 pnpm install 以同步 pnpm-lock.yaml。`);
		return 1;
	}

	if (unclassified.length > 0) {
		console.warn(
			`提示：以下 workspace 既非 Extension、Pure Skills 也非 Internal Library，已跳过其专属检查：${unclassified.join("、")}`,
		);
	}

	console.log(
		`依赖声明检查通过：${extensionCount} 个 Extension 包、${internalLibraryCount} 个 Internal Library 包声明了与 catalog 一致的 ${SHARED_DEV_DEPS.join("、")}；` +
			`${pureSkillsCount} 个 Pure Skills 包未声明；所检查包对 catalog 内依赖均写 "catalog:"。`,
	);
	return 0;
}
