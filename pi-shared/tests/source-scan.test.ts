import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collectSourceFiles, extractModuleSpecifiers, SOURCE_EXTENSIONS } from "../../scripts/lib/source-scan.mjs";

let workspaceDir: string;

beforeEach(() => {
	workspaceDir = mkdtempSync(join(tmpdir(), "pi-source-scan-"));
});

afterEach(() => {
	rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 3 });
});

function writeSource(relativePath: string, source = "export {};\n"): string {
	const path = join(workspaceDir, relativePath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, source);
	return path;
}

describe("collectSourceFiles", () => {
	it("collects index.ts and recursive src sources while skipping node_modules and non-source files", () => {
		const expected = [
			writeSource("index.ts"),
			writeSource(join("src", "entry.ts")),
			writeSource(join("src", "deep", "component.tsx")),
			writeSource(join("src", "deep", "script.mjs")),
		];
		writeSource("root-only.ts");
		writeSource(join("src", "node_modules", "dependency", "ignored.ts"));
		writeSource(join("src", "deep", "data.json"), "{}\n");
		writeSource(join("src", "README.md"), "# Documentation\n");

		expect(collectSourceFiles(workspaceDir).sort()).toEqual(expected.sort());
		expect(SOURCE_EXTENSIONS.test("data.json")).toBe(false);
	});
});

describe("extractModuleSpecifiers", () => {
	it.each([
		["a double-quoted from specifier", 'import value from "package-double";', "package-double"],
		["a single-quoted from specifier", "export { value } from 'package-single';", "package-single"],
		["a quoted dynamic import", 'const load = () => import("package-dynamic");', "package-dynamic"],
		["a template-literal dynamic import", "const load = () => import(`package-template`);", "package-template"],
		["a side-effect import", 'import "package-side-effect";', "package-side-effect"],
		["a require call", "const value = require('package-require');", "package-require"],
	])("extracts %s", (_label, source, expected) => {
		expect(extractModuleSpecifiers(source)).toEqual([expected]);
	});

	it("does not extract an interpolated template-literal import", () => {
		const source = 'const name = "model"; const load = () => import(`@scope/${name}`);';
		expect(extractModuleSpecifiers(source)).toEqual([]);
	});

	it("ignores import-like text in comments and unrelated strings", () => {
		const source = [
			'// import "line-comment";',
			'/* from "block-comment"; */',
			"const quoted = 'import \"quoted-string\"';",
			'const template = `require("template-string")`;',
		].join("\n");

		expect(extractModuleSpecifiers(source)).toEqual([]);
	});
});
