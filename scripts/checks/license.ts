/**
 * 校验「全仓单一 LICENSE」约定是否符合 docs/guides/pi-package-spec.md 的「License」一节：
 *
 * - 根 package.json 必须声明 license，且与根 LICENSE 正文推断出的 SPDX 一致；
 * - 每个 workspace 的 license 字段必须与根完全相同（不允许各包自选许可）；
 * - 包目录内不得残留任何许可副本（LICENSE / LICENCE / COPYING / LICENSE.md …）：
 *   发布时由 pnpm 打包工作区内的包自动带上工作区根 LICENSE，包内不需要、也不该有副本。
 *
 * 用法：node scripts/check.ts license
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readWorkspaceDirs } from "../lib/workspaces.ts";
import type { PackageManifest } from "../lib/workspaces.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** 常见许可正文 → SPDX 标识。命中不了就不做比对（避免对非标准文本误判）。 */
const LICENSE_SIGNATURES = [
	{ spdx: "MIT", pattern: /^MIT License\s*$/m },
	{ spdx: "ISC", pattern: /\bISC License\b/ },
	{ spdx: "Apache-2.0", pattern: /Apache License\s+Version 2\.0/ },
	{ spdx: "BSD-3-Clause", pattern: /BSD 3-Clause/ },
	{ spdx: "BSD-2-Clause", pattern: /BSD 2-Clause/ },
	{ spdx: "GPL-3.0", pattern: /GNU GENERAL PUBLIC LICENSE\s+Version 3/ },
];

/** 包目录里会被当作「许可副本」的文件名（都是打包会带上的名字）。 */
const LICENSE_FILENAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "COPYING"];

const readJson = (path: string): PackageManifest => {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
	} catch (error) {
		console.error(`无法解析 ${path}：${(error as Error).message}`);
		process.exit(1);
	}
};

export async function runLicense(_args: string[], target: string): Promise<number> {
	const problems: string[] = [];
	const rootPkg = readJson(join(repoRoot, "package.json"));
	const rootLicensePath = join(repoRoot, "LICENSE");

	if (!existsSync(rootLicensePath)) {
		problems.push("仓库根缺少 LICENSE");
	}
	const rootLicenseText = existsSync(rootLicensePath) ? readFileSync(rootLicensePath, "utf8") : "";

	const rootSpdx = rootPkg.license;
	if (typeof rootSpdx !== "string" || rootSpdx.length === 0) {
		problems.push('根 package.json: 缺少 "license" 字段（它是全仓许可的唯一来源）');
	} else {
		const detected = LICENSE_SIGNATURES.find((signature) => signature.pattern.test(rootLicenseText));
		if (detected === undefined) {
			console.log("提示：无法从根 LICENSE 文本推断 SPDX 标识，跳过与根 package.json 的比对");
		} else if (detected.spdx !== rootSpdx) {
			problems.push(`根 package.json 的 license 是 "${rootSpdx}"，但 LICENSE 正文是 ${detected.spdx}`);
		}
	}

	const workspaces = readWorkspaceDirs(repoRoot, { target });

	for (const dir of workspaces) {
		const pkgPath = join(repoRoot, dir, "package.json");
		if (!existsSync(pkgPath)) {
			problems.push(`${dir}: 缺少 package.json（pnpm-workspace.yaml 与实际目录不一致）`);
			continue;
		}
		const pkg = readJson(pkgPath);

		if (pkg.license !== rootSpdx) {
			problems.push(
				`${dir}: license 是 ${JSON.stringify(pkg.license)}，必须与根 package.json 的 ${JSON.stringify(rootSpdx)} 一致`,
			);
		}

		for (const filename of LICENSE_FILENAMES) {
			const relPath = `${dir}/${filename}`;
			if (existsSync(join(repoRoot, relPath))) {
				problems.push(`${relPath}: 包内不得有许可文件副本（pnpm 打包时会自动带上工作区根 LICENSE）`);
			}
		}
	}

	if (problems.length > 0) {
		console.error("LICENSE 约定校验失败：");
		for (const problem of problems) console.error(`  - ${problem}`);
		return 1;
	}

	console.log(`LICENSE 约定校验通过（${workspaces.length} 个 workspace，统一为 ${rootSpdx}）`);
	return 0;
}
