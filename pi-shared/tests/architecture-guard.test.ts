import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { listGenericSources, scanPlatformBranching } from "../../scripts/lib/architecture-guard.ts";
import type { ArchitectureGuardOptions, ArchitectureViolation } from "../../scripts/lib/architecture-guard.ts";

/** 临时根目录，测试结束后删除。 */
const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * 造一个一次性的包目录：`<临时根>/demo/`，`files` 的键是相对包目录的路径。
 * 守卫回报的 `file` 相对包目录的上一级，所以包目录必须叫 `demo`。
 */
function makePackage(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "architecture-guard-"));
	tempRoots.push(root);
	const packageDir = join(root, "demo");
	mkdirSync(packageDir, { recursive: true });
	for (const [path, source] of Object.entries(files)) {
		const file = join(packageDir, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, source);
	}
	return packageDir;
}

const GENERIC = "src/generic.ts";

function scan(files: Record<string, string>, options: Partial<ArchitectureGuardOptions> = {}): ArchitectureViolation[] {
	return scanPlatformBranching({ packageDir: makePackage(files), ...options });
}

describe("scanPlatformBranching", () => {
	it("reports process.platform and process.arch in the generic layer", () => {
		const packageDir = makePackage({
			"index.ts": "",
			[GENERIC]: "export const platform = process.platform;\nexport const arch = process.arch;\n",
		});
		expect(scanPlatformBranching({ packageDir })).toEqual([
			{ file: "demo/src/generic.ts", rule: "process.platform" },
			{ file: "demo/src/generic.ts", rule: "process.arch" },
		]);
	});

	it("skips the adapter paths", () => {
		const packageDir = makePackage({
			"index.ts": "",
			"src/host.ts": 'import { win32 } from "node:path";\nexport const platform = process.platform === "win32" ? process.arch : "";\n',
		});
		expect(scanPlatformBranching({ packageDir, adapterPaths: ["src/host.ts"] })).toEqual([]);
	});

	it("skips every file beneath an adapter directory", () => {
		expect(
			scan(
				{ "index.ts": "", "src/backends/x.ts": "export const platform = process.platform;\n" },
				{ adapterPaths: ["src/backends"] },
			),
		).toEqual([]);
	});

	it("reports comparisons against platform names", () => {
		expect(scan({ "index.ts": "", [GENERIC]: 'const windows = platform === "win32";\n' })).toEqual([
			{ file: "demo/src/generic.ts", rule: "platform or mechanism comparison" },
		]);
		expect(scan({ "index.ts": "", [GENERIC]: 'const notMac = "darwin" !== platform;\n' })).toEqual([
			{ file: "demo/src/generic.ts", rule: "platform or mechanism comparison" },
		]);
	});

	it("reports comparisons against the package's mechanism names", () => {
		const files = { "index.ts": "", [GENERIC]: 'const toast = backend === "windows-toast";\n' };
		expect(scan(files, { mechanismNames: ["windows-toast"] })).toEqual([
			{ file: "demo/src/generic.ts", rule: "platform or mechanism comparison" },
		]);
		expect(scan(files)).toEqual([]);
	});

	it("matches a mechanism name containing a regex metacharacter literally", () => {
		const literal = { "index.ts": "", [GENERIC]: 'const kind = backend === "a+b";\n' };
		expect(scan(literal, { mechanismNames: ["a+b"] })).toEqual([
			{ file: "demo/src/generic.ts", rule: "platform or mechanism comparison" },
		]);
		// 未转义的 `a+b` 会把 "aaab" 也当成命中。
		const other = { "index.ts": "", [GENERIC]: 'const kind = backend === "aaab";\n' };
		expect(scan(other, { mechanismNames: ["a+b"] })).toEqual([]);
	});

	it("does not report platform names inside longer strings or plain lists", () => {
		expect(scan({ "index.ts": "", [GENERIC]: 'const target = "win32-x64";\nconst platforms = ["win32"];\n' })).toEqual([]);
	});

	it("reports the platform-specific node:path implementations", () => {
		expect(scan({ "index.ts": "", "src/paths.ts": 'import { win32 } from "node:path";\n' })).toEqual([
			{ file: "demo/src/paths.ts", rule: "platform-specific node:path import" },
		]);
		expect(scan({ "index.ts": "", "src/paths.ts": 'import { join } from "node:path";\n' })).toEqual([]);
	});

	it("scans the entry file too", () => {
		expect(scan({ "index.ts": "export const platform = process.platform;\n" })).toEqual([
			{ file: "demo/index.ts", rule: "process.platform" },
		]);
	});

	it("reports when nothing is scanned", () => {
		expect(scanPlatformBranching({ packageDir: makePackage({}) })).toEqual([
			{ file: "demo", rule: "no source files scanned" },
		]);
	});

	it("does not report an empty source directory when the entry file exists", () => {
		const packageDir = makePackage({ "index.ts": "" });
		mkdirSync(join(packageDir, "src"));
		expect(scanPlatformBranching({ packageDir })).toEqual([]);
	});
});

describe("listGenericSources", () => {
	it("lists the generic sources relative to the package parent", () => {
		const packageDir = makePackage({
			"index.ts": "",
			[GENERIC]: "",
			"src/host.ts": "",
			"src/nested/more.ts": "",
		});
		expect(listGenericSources({ packageDir, adapterPaths: ["src/host.ts"] })).toEqual([
			"demo/index.ts",
			"demo/src/generic.ts",
			"demo/src/nested/more.ts",
		]);
	});
});
