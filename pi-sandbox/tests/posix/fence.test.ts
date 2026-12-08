// pi-sandbox/tests/posix/fence.test.ts
/**
 * The fence cases that only hold on POSIX: they create symlinks through
 * `symlinkSync` (privileged on Windows) or depend on POSIX separator semantics.
 * The platform requirement is answered by this directory (Windows excludes
 * `tests/posix/**` in `vitest.config.ts`) instead of by a per-case guard. The
 * Windows-side link/junction/short-name/case coverage lives in
 * `tests/win32/e2e.test.ts` and `tests/win32/fence.test.ts`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertWriteAllowed, canonicalizeTarget, FenceDenialError, isWithinRoots } from "../../src/fence";
import { escalationHintMarker } from "../../src/escalation";
import { posixPaths } from "../../src/host";

let dir: string;
let ws: string;
let outside: string;
// 注意：wsWrite 必须在 beforeEach 里构造——模块层构造会固化当时的 ws（undefined），
// 旧实现用 statSync 的 try/catch 静默吞掉 undefined 根，掩盖了这几条测试从未跑过工作区根。
let wsWrite: { mode: "workspace-write"; workspaceRoot: string; tempRoot: string };
/** 注入的会话 temp 根（spec 2026-12-02 §2）：dir/temp。dir/outside 是它的兄弟目录，真·围栏外。 */
let temp: string;
/** 大小写混排的真实根：`win32 containment` 的 POSIX 例外用它验证反斜杠是文件名字符。 */
let caseRoot: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fence-"));
	// NOTE: 目录先建再 realpath——realpathSync.native 对不存在的路径抛 ENOENT。
	mkdirSync(join(dir, "ws"), { recursive: true });
	mkdirSync(join(dir, "outside"), { recursive: true });
	mkdirSync(join(dir, "temp"));
	temp = realpathSync.native(join(dir, "temp"));
	ws = realpathSync.native(join(dir, "ws"));
	outside = realpathSync.native(join(dir, "outside"));
	wsWrite = { mode: "workspace-write", workspaceRoot: ws, tempRoot: temp };
	caseRoot = join(dir, "Case", "Demo");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("canonicalizeTarget", () => {
	it("resolves symlinks in the existing prefix, keeps the missing tail", () => {
		symlinkSync(outside, join(ws, "link"));
		expect(canonicalizeTarget(join(ws, "link", "newfile.txt"))).toBe(join(outside, "newfile.txt"));
	});
	it("follows a dangling symlink to its target spelling (Ruling 7)", () => {
		symlinkSync(join(realpathSync.native("/etc"), "sbx-probe-x"), join(ws, "d2"));
		expect(canonicalizeTarget(join(ws, "d2"))).toBe(join(realpathSync.native("/etc"), "sbx-probe-x"));
	});
});

describe("isWithinRoots", () => {
	it("ancestor identity walk catches a symlinked spelling that lexically misses", () => {
		const viaSymlink = join(dir, "ws-link", "f"); // dir/ws-link → ws（词法上不含 ws 前缀）
		symlinkSync(ws, join(dir, "ws-link"));
		expect(isWithinRoots(viaSymlink, [ws])).toBe(true);
	});
});

describe("assertWriteAllowed", () => {
	it("denies outside with marker + hint (Review Focus #1: symlink escape)", () => {
		// 逃逸目标用 /etc：它在工作区与会话 temp 根之外。尾部故意不存在（计划原文"目标不存在"），否则整条路径可被 realpath 解出。
		symlinkSync(realpathSync.native("/etc"), join(ws, "link"));
		let err: unknown;
		try { assertWriteAllowed(join(ws, "link", "sbx-nonexistent-probe"), wsWrite); } catch (e) { err = e; }
		expect(err).toBeInstanceOf(FenceDenialError);
		const msg = (err as Error).message;
		expect(msg).toContain("[sandbox: file access denied under workspace-write mode]");
		expect(msg).toContain(escalationHintMarker("operation", temp));
	});
	it("denies a dangling final-component symlink pointing outside (Ruling 7: P1 escape)", () => {
		symlinkSync(join(realpathSync.native("/etc"), `sbx-dangling-probe-${process.pid}`), join(ws, "dangling"));
		expect(() => assertWriteAllowed(join(ws, "dangling"), wsWrite)).toThrow(FenceDenialError);
	});
	it("resolves a relative dangling symlink against the link's directory and denies escape (M5)", () => {
		const etcTarget = join(realpathSync.native("/etc"), `sbx-rel-probe-${process.pid}`);
		symlinkSync(relative(ws, etcTarget), join(ws, "rel-dangling"));
		expect(canonicalizeTarget(join(ws, "rel-dangling"))).toBe(etcTarget);
		expect(() => assertWriteAllowed(join(ws, "rel-dangling"), wsWrite)).toThrow(FenceDenialError);
	});
	it("allows a dangling final-component symlink pointing inside the workspace", () => {
		symlinkSync(join(ws, "future.txt"), join(ws, "dangling-in"));
		expect(() => assertWriteAllowed(join(ws, "dangling-in"), wsWrite)).not.toThrow();
	});
});

// 需要 POSIX 真实文件系统身份回退的一侧；纯词法的 Windows 语义用例在 `tests/unit/fence-win32-semantics.test.ts`。
describe("POSIX separator semantics", () => {
	it("keeps a trailing backslash literal on POSIX (no separator widening)", () => {
		// "\" 在 POSIX 是文件名字符：根 ".../Demo\" 只包含 ".../Demo\/…"，不能因去尾
		// 而把 ".../Demo" 整棵子树也纳入（那是 POSIX 行为的扩大）。
		const weirdRoot = `${caseRoot}\\`;
		expect(isWithinRoots(join(weirdRoot, "f.txt"), [weirdRoot], posixPaths)).toBe(true);
		expect(isWithinRoots(join(caseRoot, "f.txt"), [weirdRoot], posixPaths)).toBe(false);
	});
});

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
