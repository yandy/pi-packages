import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { scanPlatformBranching } from "../../scripts/lib/architecture-guard.ts";

/**
 * 本包没有平台分支：通用层不得读取 `process.platform` / `process.arch`，也不得与平台名比较，
 * 平台名与 temp 根一律取自 `@yandy0725/pi-shared/host`。
 */
it("the generic layer never branches on the platform", () => {
	const violations = scanPlatformBranching({
		packageDir: fileURLToPath(new URL("..", import.meta.url)),
	});
	expect(violations).toEqual([]);
});
