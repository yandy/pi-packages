import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 宿主适配器（src/host.ts）与后端定义（src/backends/、src/win32/）是平台知识的全部落点。
 * 通用层不得读取 `process.platform`、不得与平台名或后端名做比较、不得绕过适配器直接使用
 * `node:path` 的平台专用实现。
 */
const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const ENTRY = fileURLToPath(new URL("../../index.ts", import.meta.url));
const ADAPTER_PATHS = ["backends", "win32", "host.ts"];

function tsFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return tsFiles(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

const genericFiles = [ENTRY, ...tsFiles(SRC)].filter((file) => {
	const path = relative(SRC, file).replaceAll("\\", "/");
	return !ADAPTER_PATHS.some((adapter) => path === adapter || path.startsWith(`${adapter}/`));
});
/** 仓库相对路径，一律正斜杠：Windows 上 `relative()` 产出反斜杠，目录前缀与断言都会错位。 */
const rel = (file: string) =>
	relative(fileURLToPath(new URL("../..", import.meta.url)), file).replaceAll("\\", "/");
const sourceOf = (file: string) => readFileSync(file, "utf8");

const PLATFORM_OR_BACKEND = /(?:===|!==)\s*"(?:win32|linux|darwin|bwrap|landlock|seatbelt|windows-acl)"|"(?:win32|linux|darwin|bwrap|landlock|seatbelt|windows-acl)"\s*(?:===|!==)/u;

describe("host/backend boundary", () => {
	it("the generic layer is scanned (the list is not empty by accident)", () => {
		expect(genericFiles.map(rel)).toEqual(
			expect.arrayContaining(["index.ts", "src/tools.ts", "src/confine.ts", "src/tool-storage/catalog.ts"]),
		);
		expect(genericFiles.map(rel)).not.toContain("src/host.ts");
	});

	it("the generic layer never reads process.platform", () => {
		const offenders = genericFiles.filter((file) => /\bprocess\.platform\b/u.test(sourceOf(file)));
		expect(offenders.map(rel)).toEqual([]);
	});

	it("the generic layer never compares against a platform name or a backend name", () => {
		const offenders = genericFiles.filter((file) => PLATFORM_OR_BACKEND.test(sourceOf(file)));
		expect(offenders.map(rel)).toEqual([]);
	});

	it("the generic layer never imports the platform-specific node:path implementations", () => {
		const offenders = genericFiles.filter((file) => /\bimport \{[^}]*\b(?:win32|posix)\b[^}]*\} from "node:path"/u.test(sourceOf(file)));
		expect(offenders.map(rel)).toEqual([]);
	});

	it("every backend declares at least one platform and the registry is the selection order", () => {
		const source = sourceOf(join(SRC, "backends", "index.ts"));
		expect(source).toMatch(/BACKENDS:\s*readonly PlatformBackend\[\] = \[bwrapBackend, landlockBackend, seatbeltBackend, windowsAclBackend\]/u);
	});
});
