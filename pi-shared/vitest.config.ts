import { defineConfig } from "vitest/config";

// 平台假设写在目录上：tests/win32 只在 Windows 上有意义，tests/posix 只在 POSIX 上有意义，
// 其余目录两个平台都跑。用例里因此不再出现 it.skipIf(process.platform …)。
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : ["tests/win32/**"];

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// 覆盖默认 exclude 时必须保留这两条，否则依赖目录里的测试也会被收进来。
		exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
	},
});
