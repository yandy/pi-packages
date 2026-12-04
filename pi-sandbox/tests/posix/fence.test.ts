// pi-sandbox/tests/posix/fence.test.ts
/**
 * The `extraRoots` case that only holds on POSIX: an extra root whose symlink
 * points outside the root must still be denied. Creating that symlink needs a
 * privilege on Windows, so the platform requirement is answered by this
 * directory (Windows excludes `tests/posix/**` in `vitest.config.ts`) instead
 * of by a per-case guard. The Windows-side link/junction escape coverage lives
 * in `tests/win32/e2e.test.ts`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertWriteAllowed, FenceDenialError } from "../../src/fence";

let dir: string;
let ws: string;
/** 注入的会话 temp 根（spec 2026-12-02 §2）：dir/temp。 */
let temp: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fence-"));
	// NOTE: 目录先建再 realpath——realpathSync.native 对不存在的路径抛 ENOENT。
	mkdirSync(join(dir, "ws"), { recursive: true });
	mkdirSync(join(dir, "temp"));
	temp = realpathSync.native(join(dir, "temp"));
	ws = realpathSync.native(join(dir, "ws"));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("extraRoots", () => {
	it("额外根内的 symlink 指向根外时被拒", () => {
		const extra = mkdtempSync(join(tmpdir(), "fence-extra-"));
		const outside = mkdtempSync(join(tmpdir(), "fence-outside-"));
		try {
			symlinkSync(outside, join(extra, "escape"));
			expect(() => assertWriteAllowed(join(extra, "escape", "x.txt"), { mode: "workspace-write", workspaceRoot: ws, tempRoot: temp, extraRoots: [extra] }))
				.toThrow(FenceDenialError);
		} finally {
			rmSync(extra, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
