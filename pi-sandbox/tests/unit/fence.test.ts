import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertWriteAllowed, canonicalizeTarget, FenceDenialError, isWithinRoots, ProtectedPathDenialError } from "../../src/fence";
import { sandboxDenialMarker } from "../../src/escalation";
import { posixPaths, win32Paths } from "../../src/host";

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

describe("win32 containment", () => {
	// win32 字面 fixture 一律用真机上不会存在的 C:\__pi_sandbox_fixture__…：若 C:\work\demo
	// 真存在，dev/ino 身份回退会命中仅大小写不同的拼写，case-sensitive 断言会假性失败。
	// 宿主形状路径：分隔符与大小写比较都按宿主 path.sep 走。不能在 POSIX 上用 "C:\..."
	// 字面路径做正例——"\" 在 POSIX 是合法文件名字符，把它当分隔符会让 /tmp/ws\..
	// 这类真实目录被误判成 /tmp/ws 的子路径（真逃逸）；Windows 形状的等价断言在
	// `tests/win32/fence.test.ts`（目录本身保证平台，无用例级门控）。
	// 根取不存在的大小写翻转拼写，身份回退无命中，结果确定。
	let caseRoot: string;
	let caseUnder: string;
	beforeEach(() => {
		caseRoot = join(dir, "Case", "Demo");
		caseUnder = join(dir, "case", "demo", "a.txt");
	});

	it("matches case-insensitively under the win32 path semantics", () => {
		expect(isWithinRoots(caseUnder, [caseRoot], win32Paths)).toBe(true);
		expect(isWithinRoots(join(dir, "case", "other", "a.txt"), [caseRoot], win32Paths)).toBe(false);
	});

	it("stays case-sensitive under the posix path semantics", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\Demo\\a.txt", ["C:\\__pi_sandbox_fixture__\\demo"], posixPaths)).toBe(false);
		expect(isWithinRoots(caseUnder, [caseRoot], posixPaths)).toBe(false);
	});

	it("uses the separator of the injected semantics instead of a hardcoded slash", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo", ["C:\\__pi_sandbox_fixture__\\demo"], win32Paths)).toBe(true);
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo2", ["C:\\__pi_sandbox_fixture__\\demo"], win32Paths)).toBe(false); // 前缀但不是子路径
		expect(isWithinRoots(caseRoot, [caseRoot], win32Paths)).toBe(true);
		expect(isWithinRoots(`${caseRoot}2`, [caseRoot], win32Paths)).toBe(false); // 前缀但不是子路径
		expect(isWithinRoots(join(caseRoot, "sub", "f.txt"), [caseRoot], win32Paths)).toBe(true);
	});

	it("does not treat a bare drive letter as a drive root", () => {
		// 裸 "C:" 是"每驱动器当前目录"（drive-relative），不是盘根 "C:\"：词法包含要求盘符后紧跟分隔符。
		// 该结果与 path.sep 无关（POSIX 上根不存在、词法与身份回退都无命中），故不 gated，Linux 也执行；
		// 正例（"C:\…" 落在 "C:\" 下）见 `fence-win32-semantics.test.ts`。
		// 实现经 DRIVE_RELATIVE_PATH guard 保证该结果在 win32 宿主上也确定（不再依赖 per-drive CWD）。
		expect(isWithinRoots("C:", ["C:\\"], win32Paths)).toBe(false);
	});

	it("honours the injected path semantics in the fence policy (win32 semantics on any host)", () => {
		// 字面 "C:\..." 路径在 Linux 上会被 canonicalizeTarget 按 POSIX 相对路径拼到 cwd 下
		// （必然拒绝），所以用真实目录 + 仅大小写不同的根拼写；dir/outside 在注入的 tempRoot 之外。
		// 覆盖同一条注入链路（canonicalizeTarget → writableRoots → isWithinRoots）。
		const caseFlippedWs = ws.toUpperCase();
		expect(caseFlippedWs).not.toBe(ws); // mkdtemp 前缀 "fence-" 保证大小写翻转后拼写必变
		const policy = {
			mode: "workspace-write" as const,
			workspaceRoot: caseFlippedWs,
			paths: win32Paths,
			tempRoot: temp,
		};
		expect(() => assertWriteAllowed(join(ws, "file.txt"), policy)).not.toThrow();
		expect(() => assertWriteAllowed(join(outside, "file.txt"), policy)).toThrowError(/file access denied/);
	});
});

describe("identity fallback robustness", () => {
	it("treats a zero ino (Windows stat fallback) as unknown identity — fail-closed", async () => {
		// 背景（2026-10-04 真机 CI 捕获）：Windows 上 libuv 的 stat 回退路径（目录句柄被
		// Defender/索引器瞬时占有时走 GetFileAttributesExW）返回 ino/dev = 0 的“未知身份”。
		// 同一 Defender 扫描窗口里 root 与 target 的祖先会同时拿到 0 —— `0 === 0` 把两个
		// 不同的目录判成同一，身份回退 fail-open（围栏误放行）。身份未知 ≠ 身份相同。
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const unknown = { dev: 0, ino: 0 } as unknown as import("node:fs").Stats;
			return { ...actual, statSync: () => unknown };
		});
		try {
			const { isWithinRoots: withUnknownIdentity } = await import("../../src/fence");
			// root（"…\bbb"）与 target 祖先（"…\aaa"）身份均未知 → 不得视为同一目录
			expect(withUnknownIdentity("C:\\tmp\\aaa\\f.txt", ["C:\\tmp\\bbb"], win32Paths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("compares the full 64-bit ino, not the rounded number form (win32 NTFS FileId)", async () => {
		// 背景（2026-10-05 真机 CI 捕获）：NTFS FileId 是 64 位（16 位序列号 + 48 位 MFT 记录号），
		// 同一父目录下相邻的两个目录只差 1。`Stats.ino` 的 number 形态超过 2^53 后按偶舍入：
		// 真机 CI 里围栏外的 outside（真身 …C5）与授予根 fake-tmp（…C4）都被读成
		// `14355223812536772`，身份回退把 outside 判成 fake-tmp（tools.test.ts 的围栏自检
		// verdict=true，fail-open，且判定链完全落在身份回退这一层上）。身份必须按完整 64 位判等。
		const rootIno = 14355223812536772n; // …C4：偶数，number 形态可精确表示（真机值）
		const targetIno = 14355223812536773n; // …C5：相邻记录，number 形态舍入到 …C4（真机值）
		expect(Number(targetIno)).toBe(Number(rootIno)); // 夹具自检：number 形态确实相撞
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			// 模拟 win32 宿主：`{ bigint: true }` 给完整 FileId，number 读取给舍入后的值。
			const statSync = ((path: string, opts?: { bigint?: boolean }) => {
				const ino = String(path).includes("fake-tmp") ? rootIno : targetIno;
				return opts?.bigint ? { dev: 1n, ino } : { dev: 1, ino: Number(ino) };
			}) as unknown as typeof actual.statSync;
			return { ...actual, statSync };
		});
		try {
			const { isWithinRoots: withExactIdentity } = await import("../../src/fence");
			// 退回 number 身份时两侧都是 14355223812536772 → 误判为同一目录 → true
			expect(withExactIdentity("C:\\tmp\\outside\\f.txt", ["C:\\tmp\\fake-tmp"], win32Paths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("treats an already-rounded number ino as unknown identity — fail-closed", async () => {
		// 身份读取的防线：异常宿主忽略 `{ bigint: true }`、只给 number 形态时，超过 2^53 的值
		// 已无法区分相邻 FileId（上一条的真机证据）。此时它不是“相同身份”，而是“无法证明身份”，
		// 与零身份同待遇：不精确 = 不匹配。这条守住 `exact` 的 isSafeInteger 口径——若退回
		// isInteger，两个不同目录的舍入值会被判成同一，fail-open 原样复现。
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			// 两个不同目录的真身在 number 形态下都是这个舍入结果（真机 CI 的观测值）
			const statSync = (() => ({ dev: 1, ino: 14355223812536772 })) as unknown as typeof actual.statSync;
			return { ...actual, statSync };
		});
		try {
			const { isWithinRoots: withRoundedIdentity } = await import("../../src/fence");
			expect(withRoundedIdentity("C:\\tmp\\outside\\f.txt", ["C:\\tmp\\fake-tmp"], win32Paths)).toBe(false);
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
