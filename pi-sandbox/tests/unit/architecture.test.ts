import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { listGenericSources, scanPlatformBranching } from "../../../scripts/lib/architecture-guard.ts";

/**
 * 宿主适配器（src/host.ts）与后端定义（src/backends/、src/win32/）是平台知识的全部落点。
 * 通用层不得读取 `process.platform` / `process.arch`、不得与平台名或后端名做比较、不得绕过适配器
 * 直接使用 `node:path` 的平台专用实现。
 */
const PACKAGE = fileURLToPath(new URL("../..", import.meta.url));
const ADAPTER_PATHS = ["src/host.ts", "src/backends", "src/win32"];
const MECHANISM_NAMES = ["bwrap", "landlock", "seatbelt", "windows-mxc", "windows-acl"];

describe("host/backend boundary", () => {
	it("the generic layer is scanned (the list is not empty by accident)", () => {
		const sources = listGenericSources({ packageDir: PACKAGE, adapterPaths: ADAPTER_PATHS });
		expect(sources).toEqual(
			expect.arrayContaining([
				"pi-sandbox/index.ts",
				"pi-sandbox/src/tools.ts",
				"pi-sandbox/src/confine.ts",
				"pi-sandbox/src/tool-storage/catalog.ts",
			]),
		);
		expect(sources).not.toContain("pi-sandbox/src/host.ts");
	});

	it("the generic layer never branches on the platform", () => {
		const violations = scanPlatformBranching({
			packageDir: PACKAGE,
			adapterPaths: ADAPTER_PATHS,
			mechanismNames: MECHANISM_NAMES,
		});
		expect(violations).toEqual([]);
	});

	it("every backend declares at least one platform and the registry is the selection order", () => {
		const source = readFileSync(join(PACKAGE, "src/backends/index.ts"), "utf8");
		expect(source).toMatch(/BACKENDS:\s*readonly PlatformBackend\[\] = \[\s*bwrapBackend,\s*landlockBackend,\s*seatbeltBackend,\s*windowsMxcBackend,\s*windowsAclBackend,?\s*\]/u);
	});
});
