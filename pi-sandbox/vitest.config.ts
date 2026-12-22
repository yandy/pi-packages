import { defineConfig } from "vitest/config";

// tests/posix 只在 POSIX 上有意义；tests/unit 在两个平台都跑。
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : [];

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// 覆盖默认 exclude 时必须保留这两条，否则依赖目录里的测试也会被收进来。
		exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
		// 测试使用进程级单例与真实 HOME/TEMP 夹具，保持文件串行，避免相互影响。
		fileParallelism: false,
	},
});
