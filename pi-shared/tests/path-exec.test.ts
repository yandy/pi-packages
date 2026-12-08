import { posix, win32 } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { enumeratePathCandidates } from "../src/path-exec.js";
import { detectHost } from "../src/host.js";

const WIN_CWD = win32.resolve("C:\\", "work");

function winList(dir: string, ...names: string[]): string[] {
	return names.map((name) => win32.join(dir, name));
}

describe("enumeratePathCandidates on POSIX", () => {
	it("walks absolute PATH entries in order, one candidate per entry", () => {
		const candidates = enumeratePathCandidates("uv", {
			platform: "linux",
			cwd: "/work/project",
			env: { PATH: ["/opt/a", "/usr/local/bin"].join(":") },
		});

		expect(candidates).toEqual([posix.join("/opt/a", "uv"), posix.join("/usr/local/bin", "uv")]);
	});

	it("ignores PATHEXT entirely", () => {
		const candidates = enumeratePathCandidates("uv", {
			platform: "darwin",
			cwd: "/work",
			env: { PATH: "/opt/a", PATHEXT: ".CMD;.EXE" },
		});

		expect(candidates).toEqual([posix.join("/opt/a", "uv")]);
	});

	it("resolves empty and relative PATH entries against the explicit cwd", () => {
		const cwd = "/work/project";
		const candidates = enumeratePathCandidates("uv", {
			platform: "linux",
			cwd,
			env: { PATH: ["/opt/a", "", "tools/bin"].join(":") },
		});

		expect(candidates).toEqual([
			posix.join("/opt/a", "uv"),
			posix.join(cwd, "uv"),
			posix.join(posix.resolve(cwd, "tools/bin"), "uv"),
		]);
	});

	it("deduplicates verbatim only: case-distinct entries stay, exact repeats collapse", () => {
		const candidates = enumeratePathCandidates("uv", {
			platform: "linux",
			cwd: "/work",
			env: { PATH: ["/opt/A", "/opt/a", "/opt/A"].join(":") },
		});

		expect(candidates).toEqual([posix.join("/opt/A", "uv"), posix.join("/opt/a", "uv")]);
	});

	it("reads PATH case-sensitively", () => {
		const candidates = enumeratePathCandidates("uv", {
			platform: "linux",
			cwd: "/work",
			env: { Path: "/opt/a" },
		});

		expect(candidates).toEqual([]);
	});

	it("treats an explicitly empty PATH value as a single empty entry", () => {
		expect(enumeratePathCandidates("uv", { platform: "linux", cwd: "/work", env: { PATH: "" } })).toEqual([
			posix.join("/work", "uv"),
		]);
	});

	it("returns no candidates when PATH is missing", () => {
		expect(enumeratePathCandidates("uv", { platform: "linux", cwd: "/work", env: {} })).toEqual([]);
	});
});

describe("enumeratePathCandidates on Windows", () => {
	it("reads mixed-case pAtH and pAtHeXt names, bare command first per entry", () => {
		const candidates = enumeratePathCandidates("pnpm", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { pAtH: ["C:\\tools", "C:\\bin"].join(";"), pAtHeXt: ".CMD;.EXE" },
		});

		expect(candidates).toEqual([
			...winList("C:\\tools", "pnpm", "pnpm.CMD", "pnpm.EXE"),
			...winList("C:\\bin", "pnpm", "pnpm.CMD", "pnpm.EXE"),
		]);
	});

	it("defaults PATHEXT to .COM;.EXE;.BAT;.CMD", () => {
		const candidates = enumeratePathCandidates("pnpm", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: "C:\\tools" },
		});

		expect(candidates).toEqual(winList("C:\\tools", "pnpm", "pnpm.COM", "pnpm.EXE", "pnpm.BAT", "pnpm.CMD"));
	});

	it("uses a custom PATHEXT and skips blank and repeated extensions", () => {
		const candidates = enumeratePathCandidates("pnpm", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: "C:\\tools", PATHEXT: ".PS1;;.ps1;.BAT" },
		});

		expect(candidates).toEqual(winList("C:\\tools", "pnpm", "pnpm.PS1", "pnpm.BAT"));
	});

	it("does not stack PATHEXT onto a command that already has an extension", () => {
		const custom = enumeratePathCandidates("playwright.cmd", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: ["C:\\a", "C:\\b"].join(";"), PATHEXT: ".EXE" },
		});
		const byDefault = enumeratePathCandidates("playwright.cmd", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: "C:\\a" },
		});

		expect(custom).toEqual(winList("C:\\a", "playwright.cmd").concat(winList("C:\\b", "playwright.cmd")));
		expect(byDefault).toEqual(winList("C:\\a", "playwright.cmd"));
	});

	it("resolves empty and relative PATH entries against the explicit cwd", () => {
		const candidates = enumeratePathCandidates("pnpm.exe", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: ["C:\\abs", "", "rel\\bin"].join(";") },
		});

		expect(candidates).toEqual([
			win32.join("C:\\abs", "pnpm.exe"),
			win32.join(WIN_CWD, "pnpm.exe"),
			win32.join(win32.resolve(WIN_CWD, "rel\\bin"), "pnpm.exe"),
		]);
	});

	it("deduplicates case-insensitively, both across entries and across PATHEXT combinations", () => {
		const candidates = enumeratePathCandidates("pnpm", {
			platform: "win32",
			cwd: WIN_CWD,
			env: { PATH: ["C:\\Tools", "c:\\tools"].join(";"), PATHEXT: ".CMD;.cmd" },
		});

		expect(candidates).toEqual(winList("C:\\Tools", "pnpm", "pnpm.CMD"));
	});

	it.each([
		["an explicitly empty PATH value", { PATH: "" }],
		["a missing PATH value", {}],
	])("treats %s as a single empty entry", (_description, env) => {
		const candidates = enumeratePathCandidates("pnpm.exe", {
			platform: "win32",
			cwd: WIN_CWD,
			env,
		});

		expect(candidates).toEqual(winList(WIN_CWD, "pnpm.exe"));
	});
});

describe("enumeratePathCandidates defaults", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("resolves relative entries against the default cwd", () => {
		const api = detectHost().paths.impl;
		const candidates = enumeratePathCandidates("uv", { env: { PATH: "relative-bin" } });

		expect(candidates[0]).toBe(api.join(api.resolve(process.cwd(), "relative-bin"), "uv"));
	});

	it("reads PATH from process.env and the current platform by default", () => {
		const api = detectHost().paths.impl;
		const bin = api.join(api.parse(process.cwd()).root, "pi-shared-default-env");
		vi.stubEnv("PATH", bin);

		expect(enumeratePathCandidates("uv.exe")).toEqual([api.join(bin, "uv.exe")]);
	});
});
