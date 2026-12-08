import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { scanPlatformBranching } from "../../scripts/lib/architecture-guard.ts";

/**
 * Platform facts may only appear in the backend definitions `src/backends.ts`; every other source
 * file is checked as the generic layer.
 */
it("the generic layer never branches on the platform", () => {
	const violations = scanPlatformBranching({
		packageDir: fileURLToPath(new URL("..", import.meta.url)),
		adapterPaths: ["src/backends.ts"],
		mechanismNames: ["notify-send", "windows-toast", "custom"],
	});
	expect(violations).toEqual([]);
});
