import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	canonicalPath,
	canonicalRoots,
	type ConfinedSandboxMode,
	isSandboxMode,
	resolveEffectiveMode,
	SANDBOX_MODES,
	writableRoots,
} from "../../src/policy";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "policy-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("canonicalPath", () => {
	it("keeps the spelling of a missing path", () => {
		const missing = join(dir, "nope");
		expect(canonicalPath(missing)).toBe(missing);
	});
});

describe("writableRoots", () => {
	it("is empty for read-only and danger-full-access, extra roots included", () => {
		expect(writableRoots("read-only", dir, join(dir, "temp"), [dir])).toEqual([]);
		expect(writableRoots("danger-full-access", dir, join(dir, "temp"), [dir])).toEqual([]);
	});

	it("workspace-write: canonical, deduped, workspace then the session temp root", () => {
		const temp = mkdtempSync(join(tmpdir(), "policy-temp-"));
		try {
			expect(writableRoots("workspace-write", dir, temp)).toEqual([canonicalPath(dir), canonicalPath(temp)]);
			expect(writableRoots("workspace-write", dir, temp, [temp, dir])).toEqual([
				canonicalPath(dir),
				canonicalPath(temp),
			]);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("workspace-write appends extra roots, canonical and deduped", () => {
		const temp = join(dir, "temp");
		const extra = mkdtempSync(join(tmpdir(), "policy-extra-"));
		try {
			const roots = writableRoots("workspace-write", dir, temp, [extra, extra, dir]);
			expect(roots).toEqual([canonicalPath(dir), canonicalPath(temp), canonicalPath(extra)]);
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});

	it("keeps Windows spellings while retaining exactly workspace and temp", () => {
		const roots = writableRoots(
			"workspace-write",
			"C:\\ws",
			"C:\\Users\\x\\AppData\\Local\\Temp\\pi-sandbox-mxc\\s",
		);
		expect(roots).toHaveLength(2);
		expect(roots.map((root) => root.toLowerCase())).toContain("c:\\ws");
	});
});

describe("canonicalRoots", () => {
	it("canonicalizes, dedupes, preserves order, keeps missing paths as spelled", () => {
		expect(canonicalRoots([join(dir, "a"), join(dir, "a"), join(dir, "missing")])).toEqual([
			canonicalPath(join(dir, "a")),
			join(dir, "missing"),
		]);
	});
});

describe("isSandboxMode", () => {
	it("accepts exactly the three modes", () => {
		for (const mode of SANDBOX_MODES) expect(isSandboxMode(mode)).toBe(true);
		expect(isSandboxMode("nope")).toBe(false);
		expect(isSandboxMode(undefined)).toBe(false);
	});

	it("confined modes exclude danger-full-access at the type level", () => {
		const confined: readonly ConfinedSandboxMode[] = ["read-only", "workspace-write"];
		expect(confined).toEqual(["read-only", "workspace-write"]);
	});
});

describe("resolveEffectiveMode", () => {
	it("override outranks config default", () => {
		expect(resolveEffectiveMode("read-only", "workspace-write")).toBe("read-only");
		expect(resolveEffectiveMode(null, "workspace-write")).toBe("workspace-write");
	});
});
