import { describe, expect, it } from "vitest";

import { buildPackedInstallSpec } from "../../scripts/lib/packed-shared.mjs";

const PACKAGE_NAME = "@yandy0725/pi-subagents";

describe("buildPackedInstallSpec", () => {
	it.each([
		["POSIX absolute path", "/tmp/pi-packed-shared/yandy0725-pi-subagents-1.1.0.tgz"],
		[
			"Windows drive-letter path with backslashes",
			String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\yandy0725-pi-subagents-1.1.0.tgz`,
		],
		[
			"path containing a tilde",
			String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\pi-packed-shared\yandy0725-pi-subagents-1.1.0.tgz`,
		],
		["path containing a space", "/tmp/pi packed shared/yandy0725-pi-subagents-1.1.0.tgz"],
		["non-ASCII path", "/tmp/共享包/发布物-1.1.0.tgz"],
	])("keeps the package name and native path for %s", (_description, tarballPath) => {
		const spec = buildPackedInstallSpec(PACKAGE_NAME, tarballPath);

		expect(spec).toBe(`npm:${PACKAGE_NAME}@file:${tarballPath}`);
		expect(spec).toContain(PACKAGE_NAME);
		expect(spec).not.toMatch(/%[\dA-Fa-f]{2}/);
	});
});
