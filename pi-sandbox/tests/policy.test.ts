import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	canonicalPath,
	canonicalRoots,
	isSandboxMode,
	isWindowsAclPlatformChain,
	resolveEffectiveMode,
	SANDBOX_MODES,
	writableRoots,
} from "../src/policy";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "policy-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("canonicalPath", () => {
	// win32 跳过：建 symlink 需特权（开发者模式/管理员）；Windows 侧链接/junction 解析由 tests/win32/e2e.test.ts 覆盖。
	it.skipIf(process.platform === "win32")("resolves symlinks", () => {
		writeFileSync(join(dir, "real"), "x");
		symlinkSync(join(dir, "real"), join(dir, "link"));
		expect(canonicalPath(join(dir, "link"))).toBe(canonicalPath(join(dir, "real")));
	});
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
	// 会话 temp 根是唯一 temp 可写根（spec 2026-12-02 §2）：工作区在前、temp 根在后，canonical 且去重。
	it("workspace-write: canonical, deduped, workspace then the session temp root", () => {
		const temp = mkdtempSync(join(tmpdir(), "policy-temp-"));
		try {
			expect(writableRoots("workspace-write", dir, temp)).toEqual([canonicalPath(dir), canonicalPath(temp)]);
			expect(writableRoots("workspace-write", dir, temp, [temp, dir])).toEqual([canonicalPath(dir), canonicalPath(temp)]);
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
	it("win32: workspace and the session temp root are the only roots (spelling kept, case folded for comparison)", () => {
		const roots = writableRoots("workspace-write", "C:\\ws", "C:\\Users\\x\\AppData\\Local\\Temp\\pi-sandbox\\s");
		expect(roots).toHaveLength(2);
		expect(roots.map((r) => r.toLowerCase())).toContain("c:\\ws");
	});
});

describe("canonicalRoots", () => {
	it("canonicalizes, dedupes, preserves order, keeps missing paths as spelled", () => {
		expect(canonicalRoots([join(dir, "a"), join(dir, "a"), join(dir, "missing")]))
			.toEqual([canonicalPath(join(dir, "a")), join(dir, "missing")]);
	});
	it.skipIf(process.platform === "win32")("folds a symlink onto its target", () => {
		mkdirSync(join(dir, "real"));
		symlinkSync(join(dir, "real"), join(dir, "link"));
		expect(canonicalRoots([join(dir, "link")])).toEqual([canonicalPath(join(dir, "real"))]);
	});
});

describe("isSandboxMode", () => {
	it("accepts exactly the three modes", () => {
		for (const m of SANDBOX_MODES) expect(isSandboxMode(m)).toBe(true);
		expect(isSandboxMode("nope")).toBe(false);
		expect(isSandboxMode(undefined)).toBe(false);
	});
});

describe("isWindowsAclPlatformChain", () => {
	it("windows-acl is the platform chain's sole candidate only on win32 without a custom runner", () => {
		expect(isWindowsAclPlatformChain("win32", null)).toBe(true);
		expect(isWindowsAclPlatformChain("win32", undefined)).toBe(true);
		expect(isWindowsAclPlatformChain("win32", ["custom-runner"])).toBe(false);
		expect(isWindowsAclPlatformChain("linux", null)).toBe(false);
		expect(isWindowsAclPlatformChain("darwin", null)).toBe(false);
	});
});

describe("resolveEffectiveMode", () => {
	it("override outranks config default", () => {
		expect(resolveEffectiveMode("read-only", "workspace-write")).toBe("read-only");
		expect(resolveEffectiveMode(null, "workspace-write")).toBe("workspace-write");
	});
});
