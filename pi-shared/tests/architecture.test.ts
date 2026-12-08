import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { scanPlatformBranching } from "../../scripts/lib/architecture-guard.ts";

/**
 * 平台事实只允许出现在宿主适配器 `src/host.ts`；其余源码按通用层检查。
 */
it("the generic layer never branches on the platform", () => {
	const violations = scanPlatformBranching({
		packageDir: fileURLToPath(new URL("..", import.meta.url)),
		adapterPaths: ["src/host.ts"],
	});
	expect(violations).toEqual([]);
});
