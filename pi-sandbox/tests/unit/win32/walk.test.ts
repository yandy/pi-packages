import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromNtPath } from "../../../src/win32/ffi.js";
import { walkTree } from "../../../src/win32/walk.js";
import { symlinkOrJunction } from "../../fixtures/links";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pi-sandbox-walk-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("walkTree", () => {
	it("visits every entry below the root, files and directories alike, without following reparse points", () => {
		const a = join(root, "a"); const b = join(a, "b");
		mkdirSync(b, { recursive: true });
		writeFileSync(join(a, "x.txt"), "x"); writeFileSync(join(b, "y.txt"), "y");
		symlinkOrJunction(b, join(a, "link"));
		const seen: string[] = [];
		const { failures } = walkTree(root, (path) => { seen.push(fromNtPath(path)); });
		expect(failures).toEqual([]);
		expect(seen.sort()).toEqual([a, b, join(a, "x.txt"), join(b, "y.txt")].sort());
	});
	it("collects a throwing visit and keeps walking", () => {
		mkdirSync(join(root, "b")); writeFileSync(join(root, "x.txt"), "x"); writeFileSync(join(root, "b", "y.txt"), "y");
		const boom = new Error("boom");
		const { failures } = walkTree(root, (path) => { if (path.endsWith("x.txt")) throw boom; });
		expect(failures).toEqual([{ path: expect.stringMatching(/x\.txt$/u), error: boom }]);
	});
});
