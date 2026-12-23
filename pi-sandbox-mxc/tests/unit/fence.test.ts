import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertWriteAllowed,
	canonicalizeTarget,
	FenceDenialError,
	isWithinRoots,
	ProtectedPathDenialError,
} from "../../src/fence";
import { posixPaths, win32Paths } from "../../src/host";

let dir: string;
let ws: string;
let outside: string;
let temp: string;
let wsWrite: { mode: "workspace-write"; workspaceRoot: string; tempRoot: string };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fence-"));
	// Create directories before realpath: realpathSync.native throws for missing paths.
	mkdirSync(join(dir, "ws"), { recursive: true });
	mkdirSync(join(dir, "outside"), { recursive: true });
	mkdirSync(join(dir, "temp"));
	temp = realpathSync.native(join(dir, "temp"));
	ws = realpathSync.native(join(dir, "ws"));
	outside = realpathSync.native(join(dir, "outside"));
	wsWrite = { mode: "workspace-write", workspaceRoot: ws, tempRoot: temp };
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("canonicalizeTarget", () => {
	it("keeps an entirely missing path's resolved spelling", () => {
		expect(canonicalizeTarget(join(ws, "a", "b"))).toBe(join(ws, "a", "b"));
	});

	it("collapses raw .. segments against the real ancestor", () => {
		const rawTarget = `${ws}${sep}sub${sep}..${sep}f`;
		expect(rawTarget).toContain(`${sep}..${sep}`);
		expect(canonicalizeTarget(rawTarget)).toBe(join(ws, "f"));
	});
});

describe("isWithinRoots", () => {
	it("lexical fast path: exact root and path-segment prefix", () => {
		expect(isWithinRoots(ws, [ws])).toBe(true);
		expect(isWithinRoots(join(ws, "a", "b"), [ws])).toBe(true);
		expect(isWithinRoots(`${ws}sibling`, [ws])).toBe(false);
	});

	it("unrelated path is outside", () => {
		expect(isWithinRoots(join(outside, "f"), [ws])).toBe(false);
	});
});

describe("assertWriteAllowed", () => {
	it("allows inside the workspace, including missing tails", () => {
		expect(() => assertWriteAllowed(join(ws, "new", "dir", "file.txt"), wsWrite)).not.toThrow();
	});

	it("grants the session temp root and denies the host temp dir outside it", () => {
		expect(() => assertWriteAllowed(join(temp, "sbx-test-x"), wsWrite)).not.toThrow();
		const hostTempProbe = join(canonicalizeTarget(tmpdir()), `sbx-test-x-${process.pid}`);
		expect(() => assertWriteAllowed(hostTempProbe, wsWrite)).toThrow(FenceDenialError);
	});

	it("read-only denies everything, even inside the workspace", () => {
		expect(() =>
			assertWriteAllowed(join(ws, "f"), { mode: "read-only", workspaceRoot: ws, tempRoot: temp }),
		).toThrow(FenceDenialError);
	});

	it("danger-full-access allows anywhere", () => {
		expect(() =>
			assertWriteAllowed("/etc/hosts", { mode: "danger-full-access", workspaceRoot: ws, tempRoot: temp }),
		).not.toThrow();
	});

	it("resolves a relative path against the process cwd before checking", () => {
		// A relative path cannot be proven inside the temp fixture; it must fail closed rather
		// than accidentally matching a root through string prefixes.
		expect(() => assertWriteAllowed("relative-probe.txt", wsWrite)).toThrow(FenceDenialError);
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
		expect(() => assertWriteAllowed(join(ws, ".pi", "extensions", "x.ts"), policy)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("keeps nested writable aliases inside the protected root denied", () => {
		const nested = join(ws, ".pi", "extensions");
		const policy = { ...wsWrite, extraRoots: [nested] };
		expect(() => assertWriteAllowed(join(nested, "x.ts"), policy)).toThrow(ProtectedPathDenialError);
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("allows the path under danger-full-access and keeps read-only's generic denial", () => {
		const target = join(ws, ".pi", "settings.json");
		expect(() =>
			assertWriteAllowed(target, { mode: "danger-full-access", workspaceRoot: ws, tempRoot: temp }),
		).not.toThrow();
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
			expect(message).toContain("[sandbox: file access denied under workspace-write mode]");
			expect(message).toMatch(/project configuration directory/u);
			expect(message).toContain(`path: ${join(ws, ".pi", "settings.json")}`);
			expect(message).toMatch(/confined shell/u);
			expect(message).toMatch(/reads? may be denied|may be denied/u);
			expect(message).toMatch(/empty or hidden/u);
			expect(message).toContain("write/edit");
			expect(message).toMatch(/fence always denies/u);
			expect(message).toMatch(/built-in `read` tool/u);
			expect(message).toContain("single file");
			expect(message).toContain("danger-full-access");
			expect(message).not.toContain("stays read-only");
			expect(message).not.toContain("writable here");
			expect(message).not.toContain("UV_CACHE_DIR");
		}
	});
});

describe("extraRoots", () => {
	it("allows writes inside an extra root and denies outside it", () => {
		const extra = mkdtempSync(join(tmpdir(), "fence-extra-"));
		const other = mkdtempSync(join(tmpdir(), "fence-outside-"));
		try {
			const policy = { ...wsWrite, extraRoots: [extra] };
			expect(() => assertWriteAllowed(join(extra, "ok.txt"), policy)).not.toThrow();
			expect(() => assertWriteAllowed(join(other, "no.txt"), policy)).toThrow(FenceDenialError);
		} finally {
			rmSync(extra, { recursive: true, force: true });
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("read-only ignores extra roots", () => {
		expect(() =>
			assertWriteAllowed(join(ws, "f"), {
				mode: "read-only",
				workspaceRoot: ws,
				tempRoot: temp,
				extraRoots: [ws],
			}),
		).toThrow(FenceDenialError);
	});
});

describe("injected win32 containment", () => {
	let caseRoot: string;
	let caseUnder: string;

	beforeEach(() => {
		caseRoot = join(dir, "Case", "Demo");
		caseUnder = join(dir, "case", "demo", "a.txt");
	});

	it("matches case-insensitively under win32 path semantics", () => {
		expect(isWithinRoots(caseUnder, [caseRoot], win32Paths)).toBe(true);
		expect(isWithinRoots(join(dir, "case", "other", "a.txt"), [caseRoot], win32Paths)).toBe(false);
	});

	it("stays case-sensitive under posix path semantics", () => {
		expect(
			isWithinRoots("C:\\__pi_sandbox_mxc_fixture__\\Demo\\a.txt", ["C:\\__pi_sandbox_mxc_fixture__\\demo"], posixPaths),
		).toBe(false);
		expect(isWithinRoots(caseUnder, [caseRoot], posixPaths)).toBe(false);
	});

	it("uses the separator of the injected semantics instead of a hardcoded slash", () => {
		const root = "C:\\__pi_sandbox_mxc_fixture__\\demo";
		expect(isWithinRoots(root, [root], win32Paths)).toBe(true);
		expect(isWithinRoots(`${root}2`, [root], win32Paths)).toBe(false);
		expect(isWithinRoots(join(caseRoot, "sub", "f.txt"), [caseRoot], win32Paths)).toBe(true);
	});

	it("does not treat a bare drive letter as a drive root", () => {
		expect(isWithinRoots("C:", ["C:\\"], win32Paths)).toBe(false);
	});

	it("honours injected path semantics through the full write policy", () => {
		const caseFlippedWs = ws.toUpperCase();
		expect(caseFlippedWs).not.toBe(ws);
		const policy = {
			mode: "workspace-write" as const,
			workspaceRoot: caseFlippedWs,
			paths: win32Paths,
			tempRoot: temp,
		};
		expect(() => assertWriteAllowed(join(ws, "file.txt"), policy)).not.toThrow();
		expect(() => assertWriteAllowed(join(outside, "file.txt"), policy)).toThrowError(/file access denied/u);
	});
});

describe("identity fallback robustness", () => {
	it("treats a zero ino (Windows stat fallback) as unknown identity and fails closed", async () => {
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const unknown = { dev: 0, ino: 0 } as unknown as import("node:fs").Stats;
			return { ...actual, statSync: () => unknown };
		});
		try {
			const { isWithinRoots: withUnknownIdentity } = await import("../../src/fence");
			expect(withUnknownIdentity("C:\\tmp\\aaa\\f.txt", ["C:\\tmp\\bbb"], win32Paths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("compares the full 64-bit ino, not the rounded number form", async () => {
		const rootIno = 14355223812536772n;
		const targetIno = 14355223812536773n;
		expect(Number(targetIno)).toBe(Number(rootIno));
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
			const { isWithinRoots: withExactIdentity } = await import("../../src/fence");
			expect(withExactIdentity("C:\\tmp\\outside\\f.txt", ["C:\\tmp\\fake-tmp"], win32Paths)).toBe(false);
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("treats an already-rounded number ino as unknown identity and fails closed", async () => {
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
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
