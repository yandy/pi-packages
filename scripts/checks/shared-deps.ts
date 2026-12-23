/**
 * 校验各 workspace 对私有共享包 `@yandy0725/pi-shared` 的依赖声明是否符合
 * docs/guides/pi-package-spec.md 的「Internal Library 依赖对」。
 *
 * 规则与判据见 `scripts/lib/shared-deps.ts`。这个脚本挡的是 workspace 链接掩盖的坏包：
 * 缺 `bundleDependencies` 时本地测试、typecheck、lint 全绿，只有装出来的 tarball 会
 * 在启动时报 `Cannot find module`。
 *
 * 用法：node scripts/check.ts shared-deps
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkSharedDeps, SHARED_PACKAGE } from "../lib/shared-deps.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export async function runSharedDeps(_args: string[], target: string): Promise<number> {
	const problems = checkSharedDeps(repoRoot, target);

	if (problems.length > 0) {
		console.error("共享包依赖声明检查失败（规范：docs/guides/pi-package-spec.md 的「Internal Library 依赖对」）：");
		for (const problem of problems) console.error(`  - ${problem}`);
		console.error(`\n共 ${problems.length} 项问题。修复后在仓库根运行 pnpm install 以同步 pnpm-lock.yaml。`);
		return 1;
	}

	console.log(
		`共享包依赖检查通过（${target === "." ? "全仓" : target}）：引用 "${SHARED_PACKAGE}/*" 的公开包都成对声明了 devDependencies "workspace:*" 与 ` +
			`bundleDependencies，且没有 workspace 把它写进 dependencies。`,
	);
	return 0;
}
