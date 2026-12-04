// pi-sandbox/tests/posix/policy.test.ts
/**
 * The `policy` canonicalization cases that only hold on POSIX: both create a
 * real symlink and assert the resolved target. Creating a symlink needs a
 * privilege on Windows, so the platform requirement is answered by this
 * directory (Windows excludes `tests/posix/**` in `vitest.config.ts`) instead
 * of by a per-case guard. The Windows-side link/junction resolution lives in
 * `tests/win32/e2e.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalPath, canonicalRoots } from "../../src/policy";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "policy-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("canonicalPath", () => {
	it("resolves symlinks", () => {
		writeFileSync(join(dir, "real"), "x");
		symlinkSync(join(dir, "real"), join(dir, "link"));
		expect(canonicalPath(join(dir, "link"))).toBe(canonicalPath(join(dir, "real")));
	});
});

describe("canonicalRoots", () => {
	it("folds a symlink onto its target", () => {
		mkdirSync(join(dir, "real"));
		symlinkSync(join(dir, "real"), join(dir, "link"));
		expect(canonicalRoots([join(dir, "link")])).toEqual([canonicalPath(join(dir, "real"))]);
	});
});
