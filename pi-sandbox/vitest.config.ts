import { defineConfig } from "vitest/config";

// 平台假设写在目录上：tests/win32 只在 Windows 上有意义，tests/posix 只在 POSIX 上有意义，
// tests/unit 两个平台都跑。用例里因此不再出现 it.skipIf(process.platform …)。
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : ["tests/win32/**"];

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// 覆盖默认 exclude 时必须保留这两条，否则依赖目录里的测试也会被收进来。
		exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
		// 真机套件会对夹具目录做常驻 ACL 授权（首次授权在目标树上急切传播），
		// 而 diagnose-script 的「前后不变」断言可能在同一棵树（如 %TEMP%）下建夹具——必须串行。
		fileParallelism: false,
	},
});
