import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// 本包的 win32 真机套件会对夹具目录做常驻 ACL 授权（e2e 的工作区、额外根与会话 temp 夹具，
		// 首次授权在目标树上急切传播），而 diagnose-script 等“前后不变”断言可能在同一棵树
		//（如 %TEMP%）下建夹具——文件级并行会让授权传播插进断言的 before/after 之间（真机首跑
		// 已复现），故串行。
		fileParallelism: false,
	},
});
