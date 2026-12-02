import { describe, expect, it } from "vitest";

import { buildPackedInstallSpec, validateToolProbe } from "../../scripts/lib/packed-shared.ts";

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

/** 隔离安装树里某个包的目录（POSIX 形式）。 */
const INSTALL_DIR = `/tmp/pi-packed-shared-agent/npm/node_modules/${PACKAGE_NAME}`;

/** probe 扩展写到临时文件的形状：只有工具名与 `sourceInfo.path`。 */
function probePayload(entries: unknown[]): Record<string, unknown> {
	return { tools: entries };
}

describe("validateToolProbe", () => {
	it("accepts every expected tool from inside the isolated install", () => {
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR)).toEqual([]);
	});

	it("reports an expected tool the installed extension did not register", () => {
		const payload = probePayload([{ name: "other_tool", path: `${INSTALL_DIR}/index.ts` }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("describe_image");
		expect(problems[0]).toContain("没有注册");
	});

	it("reports a tool loaded from outside the isolated install", () => {
		const payload = probePayload([{ name: "describe_image", path: "/home/user/.pi/agent/extensions/vision.ts" }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("describe_image");
		expect(problems[0]).toContain("/home/user/.pi/agent/extensions/vision.ts");
	});

	it.each([
		["a non-object payload", "not json object"],
		["an array payload", [{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }]],
		["a payload without a tools array", { tools: "describe_image" }],
	])("rejects %s", (_description, payload) => {
		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
	});

	it("rejects probe entries that are not name/path pairs", () => {
		const payload = probePayload(["describe_image", { name: "describe_image" }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems.length).toBeGreaterThan(0);
		expect(problems.join("\n")).toContain("describe_image");
	});

	it("compares Windows paths case-insensitively without accepting a sibling prefix", () => {
		const installDir = String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\agent\npm\node_modules\@yandy0725\pi-vision-tools`;
		const sameTree = probePayload([{ name: "describe_image", path: `${installDir.toUpperCase()}\\index.ts` }]);
		const sibling = probePayload([
			{
				name: "describe_image",
				path: String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\agent\npm\node_modules\@yandy0725\pi-vision-tools-evil\index.ts`,
			},
		]);

		expect(validateToolProbe(sameTree, ["describe_image"], installDir, "win32")).toEqual([]);
		expect(validateToolProbe(sibling, ["describe_image"], installDir, "win32")).toHaveLength(1);
	});

	it("does not accept a sibling prefix on POSIX paths", () => {
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}-evil/index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR, "linux")).toHaveLength(1);
	});
});
