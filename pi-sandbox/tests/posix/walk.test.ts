// pi-sandbox/tests/posix/walk.test.ts
/**
 * The one `walkTree` case that only holds on POSIX: a directory with mode 0o000
 * cannot be listed there, while Windows has no such permission bit.
 *
 * It lives in `tests/posix/` so the platform requirement is answered by the
 * directory (Windows excludes the whole directory in `vitest.config.ts`) instead
 * of by a `process.platform` guard on the case. The `getuid() === 0` skip stays:
 * root can read a 0o000 directory on any POSIX host, so the case cannot observe
 * the failure it pins there.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { walkTree } from "../../src/win32/walk.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pi-sandbox-walk-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("walkTree", () => {
	it.skipIf(process.getuid?.() === 0)("collects a directory that cannot be listed", () => {
		const b = join(root, "b"); mkdirSync(b); writeFileSync(join(root, "x.txt"), "x");
		chmodSync(b, 0o000);
		try {
			const { failures } = walkTree(root, () => {});
			expect(failures.map((f) => f.path)).toEqual([expect.stringMatching(/b$/u)]);
		} finally { chmodSync(b, 0o700); }
	});
});
