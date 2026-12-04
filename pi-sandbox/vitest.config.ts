import { defineConfig } from "vitest/config";

// 平台能力分目录：tests/win32 需要真实 Win32 API（或真实入口进程），非 Windows 上整目录跳过；
// tests/posix 验证非 Windows 行为，Windows 上整目录跳过。用例里因此不再出现 it.skipIf(process.platform …)。
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : ["tests/win32/**"];

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// 覆盖 vitest 默认 exclude 时必须保留 node_modules/dist，否则会把依赖里的测试也收进来。
		exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
		// 保留既有注释与设置：真机套件的授权传播与「前后不变」断言不能并行。
		// 本包的 win32 真机套件会对夹具目录做常驻 ACL 授权（e2e 的工作区、额外根与会话 temp 夹具，
		// 首次授权在目标树上急切传播），而 diagnose-script 等“前后不变”断言可能在同一棵树
		//（如 %TEMP%）下建夹具——文件级并行会让授权传播插进断言的 before/after 之间（真机首跑
		// 已复现），故串行。
		fileParallelism: false,
	},
});
