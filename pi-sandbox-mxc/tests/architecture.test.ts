import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { listGenericSources, scanPlatformBranching } from "../../scripts/lib/architecture-guard.ts";

/**
 * 平台事实只允许落在宿主适配器、后端定义与 runtime 机制适配器；
 * 入口和其余通用层不得读取 process.platform / process.arch，也不得比较三端机制名。
 */
const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const ADAPTER_PATHS = ["src/host.ts", "src/backends", "src/runtime"];
const MECHANISM_NAMES = ["processcontainer", "bubblewrap", "seatbelt"];

describe("host/backend boundary", () => {
	it("scans the extension entry so an empty source tree cannot pass accidentally", () => {
		const sources = listGenericSources({ packageDir: PACKAGE_DIR, adapterPaths: ADAPTER_PATHS });
		expect(sources).toContain("pi-sandbox-mxc/index.ts");
	});

	it("the generic layer never branches on the platform or compares mechanism names", () => {
		const violations = scanPlatformBranching({
			packageDir: PACKAGE_DIR,
			adapterPaths: ADAPTER_PATHS,
			mechanismNames: MECHANISM_NAMES,
		});
		expect(violations).toEqual([]);
	});

	it("keeps legacy runners, pi-sandbox internals and terminal-only UI out of the assembled tool chain", () => {
		for (const file of ["index.ts", join("src", "tools.ts")]) {
			const source = readFileSync(join(PACKAGE_DIR, file), "utf-8");
			expect(source).not.toMatch(/runnerCommand|runnerFailureSignatures/u);
			expect(source).not.toMatch(/from\s+["'][^"']*pi-sandbox\//u);
			expect(source).not.toMatch(/\.ui\.(?:custom|setWidget|setFooter|setHeader|onTerminalInput)\b/u);
		}
	});
});
