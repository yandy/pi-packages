import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertWriteAllowed, canonicalizeTarget, FenceDenialError, isWithinRoots, ProtectedPathDenialError } from "../../src/fence";
import { sandboxDenialMarker } from "../../src/escalation";
import { posixPaths } from "../../src/host";

let dir: string;
let ws: string;
let outside: string;
// 注意：wsWrite 必须在 beforeEach 里构造——模块层构造会固化当时的 ws（undefined），
// 旧实现用 statSync 的 try/catch 静默吞掉 undefined 根，掩盖了这几条测试从未跑过工作区根。
let wsWrite: { mode: "workspace-write"; workspaceRoot: string; tempRoot: string };
/** 注入的会话 temp 根（spec 2026-12-02 §2）：dir/temp。dir/outside 是它的兄弟目录，真·围栏外。 */
let temp: string;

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
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("canonicalizeTarget", () => {
	it("keeps an entirely missing path's resolved spelling", () => {
		expect(canonicalizeTarget(join(ws, "a", "b"))).toBe(join(ws, "a", "b"));
	});
	it("collapses .. lexically against the real ancestor", () => {
		expect(canonicalizeTarget(join(ws, "sub", "..", "f"))).toBe(join(ws, "f"));
	});
});

describe("isWithinRoots", () => {
	it("lexical fast path: exact root and prefix", () => {
		expect(isWithinRoots(ws, [ws])).toBe(true);
		expect(isWithinRoots(join(ws, "a/b"), [ws])).toBe(true);
		expect(isWithinRoots(`${ws}sibling`, [ws])).toBe(false); // 字符串前缀但非路径段边界
	});
	it("unrelated path → false", () => {
		expect(isWithinRoots(join(outside, "f"), [ws])).toBe(false);
	});
});

describe("assertWriteAllowed", () => {
	it("allows inside the workspace, including missing tails", () => {
		expect(() => assertWriteAllowed(join(ws, "new/dir/file.txt"), wsWrite)).not.toThrow();
	});
	// 会话 temp 根是唯一 temp 可写根：宿主 os.tmpdir() 本身不再可写，只有显式注入的 tempRoot 是。
	it("grants the session temp root and denies the host temp dir outside it", () => {
		expect(() => assertWriteAllowed(join(temp, "sbx-test-x"), wsWrite)).not.toThrow();
		expect(() => assertWriteAllowed(join(canonicalizeTarget(tmpdir()), `sbx-test-x-${process.pid}`), wsWrite)).toThrow(FenceDenialError);
	});
	it("read-only denies everything, even inside the workspace", () => {
		expect(() => assertWriteAllowed(join(ws, "f"), { mode: "read-only", workspaceRoot: ws, tempRoot: temp })).toThrow(FenceDenialError);
	});
	it("danger-full-access allows anywhere", () => {
		expect(() => assertWriteAllowed("/etc/hosts", { mode: "danger-full-access", workspaceRoot: ws, tempRoot: temp })).not.toThrow();
	});
});

describe("project config directory protection", () => {
	it("denies creating a missing config directory and its settings file", () => {
		const target = join(ws, ".pi", "settings.json");
		expect(() => assertWriteAllowed(target, wsWrite)).toThrow(ProtectedPathDenialError);
		expect(() => assertWriteAllowed(target, wsWrite)).toThrow(FenceDenialError);
	});

	it("does not protect names that merely share a prefix", () => {
		expect(() => assertWriteAllowed(join(ws, ".pix", "x"), wsWrite)).not.toThrow();
		expect(() => assertWriteAllowed(join(ws, ".pignore"), wsWrite)).not.toThrow();
	});

	it("cannot be overridden by an extra writable root", () => {
		const policy = { ...wsWrite, extraRoots: [join(ws, ".pi")] };
		expect(() => assertWriteAllowed(join(ws, ".pi", "extensions", "x.ts"), policy)).toThrow(ProtectedPathDenialError);
	});

	it("allows the path under danger-full-access and keeps read-only's generic denial", () => {
		const target = join(ws, ".pi", "settings.json");
		expect(() => assertWriteAllowed(target, { mode: "danger-full-access", workspaceRoot: ws, tempRoot: temp })).not.toThrow();
		try {
			assertWriteAllowed(target, { mode: "read-only", workspaceRoot: ws, tempRoot: temp });
			expect.unreachable("read-only must deny");
		} catch (error) {
			expect(error).toBeInstanceOf(FenceDenialError);
			expect(error).not.toBeInstanceOf(ProtectedPathDenialError);
		}
	});

	it("uses the protected-path denial copy without generic writable-root advice", () => {
		try {
			assertWriteAllowed(join(ws, ".pi", "settings.json"), wsWrite);
			expect.unreachable("protected path must deny");
		} catch (error) {
			expect(error).toBeInstanceOf(ProtectedPathDenialError);
			const message = (error as Error).message;
			expect(message).toContain(sandboxDenialMarker("workspace-write"));
			expect(message).toMatch(/project configuration directory/u);
			expect(message).toContain(`path: ${join(ws, ".pi", "settings.json")}`);
			expect(message).not.toContain("writable here");
			expect(message).not.toContain("UV_CACHE_DIR");
		}
	});

	it("follows a symlink from a workspace alias into the config directory", () => {
		mkdirSync(join(ws, ".pi"), { recursive: true });
		symlinkSync(join(ws, ".pi"), join(ws, "link-to-pi"), "dir");
		expect(() => assertWriteAllowed(join(ws, "link-to-pi", "agents", "x.md"), wsWrite)).toThrow(ProtectedPathDenialError);
	});

	it("protects through the lexical path when the config directory itself is a symlink to an allowed extra root", () => {
		const extra = join(dir, "pi-target");
		mkdirSync(extra, { recursive: true });
		symlinkSync(extra, join(ws, ".pi"), "dir");
		const policy = { ...wsWrite, extraRoots: [extra] };
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(ProtectedPathDenialError);
		// The same real directory is protected when addressed through its direct extra-root path.
		expect(() => assertWriteAllowed(join(extra, "settings.json"), policy)).toThrow(ProtectedPathDenialError);
	});

	it("denies a missing tail through an ancestor symlink", () => {
		mkdirSync(join(ws, ".pi"), { recursive: true });
		symlinkSync(join(ws, ".pi"), join(ws, "alias"), "dir");
		expect(() => assertWriteAllowed(join(ws, "alias", "new", "settings.json"), wsWrite)).toThrow(ProtectedPathDenialError);
	});
});

;

;

describe("identity fallback robustness", () => {
	it("treats a zero ino as unknown identity — fail-closed", async () => {
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const unknown = { dev: 0, ino: 0 } as unknown as import("node:fs").Stats;
			return { ...actual, statSync: () => unknown };
		});
		try {
			const { isWithinRoots } = await import("../../src/fence");
			// Unknown identities never prove that two directories are the same.
			expect(isWithinRoots("/tmp/aaa/f.txt", ["/tmp/bbb"], posixPaths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("compares distinct large bigint identities without number rounding", async () => {
		const rootIno = 14355223812536772n;
		const targetIno = 14355223812536773n;
		expect(Number(targetIno)).toBe(Number(rootIno)); // The number forms collide after rounding.
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const statSync = ((path: string, opts?: { bigint?: boolean }) => {
				const ino = String(path).includes("fake-tmp") ? rootIno : targetIno;
				return opts?.bigint ? { dev: 1n, ino } : { dev: 1, ino: Number(ino) };
			}) as unknown as typeof actual.statSync;
			return { ...actual, statSync };
		});
		try {
			const { isWithinRoots } = await import("../../src/fence");
			expect(isWithinRoots("/tmp/outside/f.txt", ["/tmp/fake-tmp"], posixPaths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("treats an already-rounded number ino as unknown identity — fail-closed", async () => {
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const statSync = (() => ({ dev: 1, ino: 14355223812536772 })) as unknown as typeof actual.statSync;
			return { ...actual, statSync };
		});
		try {
			const { isWithinRoots } = await import("../../src/fence");
			// An imprecise number cannot prove equality, even when both sides carry the same rounded value.
			expect(isWithinRoots("/tmp/outside/f.txt", ["/tmp/fake-tmp"], posixPaths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});
});

describe("extraRoots", () => {
	// extra/outside 都建在 os.tmpdir() 下；注入的会话 temp 根（dir/temp）不是它们的祖先，
	// 判定只依赖 ws + tempRoot + extraRoots（testing.md「参数注入」）。
	it("workspace-write: 额外根内可写，根外仍拒", () => {
		const extra = mkdtempSync(join(tmpdir(), "fence-extra-"));
		const outside = mkdtempSync(join(tmpdir(), "fence-outside-"));
		try {
			const policy = { mode: "workspace-write" as const, workspaceRoot: ws, tempRoot: temp, extraRoots: [extra] };
			expect(() => assertWriteAllowed(join(extra, "ok.txt"), policy)).not.toThrow();
			expect(() => assertWriteAllowed(join(outside, "no.txt"), policy)).toThrow(FenceDenialError);
		} finally {
			rmSync(extra, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
	it("read-only 忽略额外根", () => {
		expect(() => assertWriteAllowed(join(ws, "f"), { mode: "read-only", workspaceRoot: ws, tempRoot: temp, extraRoots: [ws] }))
			.toThrow(FenceDenialError);
	});
});
