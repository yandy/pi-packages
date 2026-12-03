import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromNtPath } from "../src/win32/ffi.js";
import { walkTree } from "../src/win32/walk.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pi-sandbox-walk-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("walkTree", () => {
	it("visits every entry below the root, files and directories alike, without following reparse points", () => {
		const a = join(root, "a"); const b = join(a, "b");
		mkdirSync(b, { recursive: true });
		writeFileSync(join(a, "x.txt"), "x"); writeFileSync(join(b, "y.txt"), "y");
		symlinkSync(b, join(a, "link"), process.platform === "win32" ? "junction" : "dir");
		const seen: string[] = [];
		const { failures } = walkTree(root, (path) => { seen.push(fromNtPath(path)); });
		expect(failures).toEqual([]);
		expect(seen.sort()).toEqual([a, b, join(a, "x.txt"), join(b, "y.txt")].sort());
	});
	it.skipIf(process.platform !== "win32")("hands visit the NT-spelled path", () => {
		writeFileSync(join(root, "x.txt"), "x");
		const seen: string[] = [];
		walkTree(root, (path) => { seen.push(path); });
		expect(seen[0]?.startsWith("\\\\?\\")).toBe(true);
	});
	it("collects a throwing visit and keeps walking", () => {
		mkdirSync(join(root, "b")); writeFileSync(join(root, "x.txt"), "x"); writeFileSync(join(root, "b", "y.txt"), "y");
		const boom = new Error("boom");
		const { failures } = walkTree(root, (path) => { if (path.endsWith("x.txt")) throw boom; });
		expect(failures).toEqual([{ path: expect.stringMatching(/x\.txt$/u), error: boom }]);
	});
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("collects a directory that cannot be listed", () => {
		const b = join(root, "b"); mkdirSync(b); writeFileSync(join(root, "x.txt"), "x");
		chmodSync(b, 0o000);
		try {
			const { failures } = walkTree(root, () => {});
			expect(failures.map((f) => f.path)).toEqual([expect.stringMatching(/b$/u)]);
		} finally { chmodSync(b, 0o700); }
	});
});
