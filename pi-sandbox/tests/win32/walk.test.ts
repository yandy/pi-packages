// pi-sandbox/tests/win32/walk.test.ts
/**
 * The one `walkTree` case that only holds on Windows: `visit` receives the
 * NT-spelled path (`\\?\…`). Off Windows the walker hands out plain paths, so
 * the platform requirement is answered by this directory (non-Windows excludes
 * `tests/win32/**` in `vitest.config.ts`) instead of by a per-case guard. The
 * cross-platform cases live in `tests/unit/win32/walk.test.ts`, the unlistable
 * directory case in `tests/posix/walk.test.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { walkTree } from "../../src/win32/walk.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pi-sandbox-walk-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("walkTree", () => {
	it("hands visit the NT-spelled path", () => {
		writeFileSync(join(root, "x.txt"), "x");
		const seen: string[] = [];
		walkTree(root, (path) => { seen.push(path); });
		expect(seen[0]?.startsWith("\\\\?\\")).toBe(true);
	});
});
