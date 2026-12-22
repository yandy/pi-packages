// POSIX-only real symlink cases. Windows runs the equivalent directory-junction coverage in
// tests/win32/fence.test.ts; neither file uses per-case platform skips.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	assertWriteAllowed,
	canonicalizeTarget,
	FenceDenialError,
	isWithinRoots,
	ProtectedPathDenialError,
} from "../../src/fence";

let dir: string;
let ws: string;
let outside: string;
let temp: string;
let wsWrite: { mode: "workspace-write"; workspaceRoot: string; tempRoot: string };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fence-posix-"));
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

describe("symlink escape resistance", () => {
	it("rejects a target through a symlinked ancestor", () => {
		symlinkSync(outside, join(ws, "link"));
		expect(() => assertWriteAllowed(join(ws, "link", "newfile.txt"), wsWrite)).toThrow(FenceDenialError);
	});

	it("resolves a raw link/../ target in filesystem order before checking", () => {
		const child = join(outside, "child");
		mkdirSync(child);
		symlinkSync(child, join(ws, "link"), "dir");
		const rawTarget = `${ws}/link/../outside-file`;
		expect(() => assertWriteAllowed(rawTarget, wsWrite)).toThrow(FenceDenialError);
		expect(canonicalizeTarget(rawTarget)).toBe(join(outside, "outside-file"));
	});

	it("does not treat a dangling symlink as a safe missing target", () => {
		symlinkSync(join(outside, "future-file"), join(ws, "dangling"));
		expect(() => assertWriteAllowed(join(ws, "dangling"), wsWrite)).toThrow(FenceDenialError);
	});

	it("follows a relative dangling symlink against the link directory", () => {
		const target = join(outside, `relative-probe-${process.pid}`);
		symlinkSync(relative(ws, target), join(ws, "relative-dangling"));
		expect(canonicalizeTarget(join(ws, "relative-dangling"))).toBe(target);
		expect(() => assertWriteAllowed(join(ws, "relative-dangling"), wsWrite)).toThrow(FenceDenialError);
	});

	it("allows a dangling final-component symlink whose target is inside the workspace", () => {
		symlinkSync(join(ws, "future.txt"), join(ws, "dangling-in"));
		expect(() => assertWriteAllowed(join(ws, "dangling-in"), wsWrite)).not.toThrow();
	});

	it("catches a symlinked workspace spelling that misses the lexical prefix", () => {
		const wsLink = join(dir, "ws-link");
		symlinkSync(ws, wsLink);
		expect(isWithinRoots(join(wsLink, "f"), [ws])).toBe(true);
	});

	it("denies an extra-root symlink that points outside the granted roots", () => {
		const extra = mkdtempSync(join(tmpdir(), "fence-extra-"));
		try {
			symlinkSync(outside, join(extra, "escape"));
			const policy = { ...wsWrite, extraRoots: [extra] };
			expect(() => assertWriteAllowed(join(extra, "escape", "x.txt"), policy)).toThrow(FenceDenialError);
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});
});

describe("project config symlink aliases", () => {
	it("denies a missing config root through the real workspace and another alias", () => {
		const workspaceAlias = join(dir, "workspace-alias");
		const anotherAlias = join(dir, "another-workspace-alias");
		symlinkSync(ws, workspaceAlias, "dir");
		symlinkSync(ws, anotherAlias, "dir");
		const policy = { ...wsWrite, workspaceRoot: workspaceAlias };
		expect(existsSync(join(ws, ".pi"))).toBe(false);
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
		expect(() => assertWriteAllowed(join(anotherAlias, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("follows a symlink from a workspace alias into the config directory", () => {
		mkdirSync(join(ws, ".pi"), { recursive: true });
		symlinkSync(join(ws, ".pi"), join(ws, "link-to-pi"), "dir");
		expect(() => assertWriteAllowed(join(ws, "link-to-pi", "agents", "x.md"), wsWrite)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("protects the config root lexically when it is a symlink to an allowed extra root", () => {
		const extra = join(dir, "pi-target");
		mkdirSync(extra, { recursive: true });
		symlinkSync(extra, join(ws, ".pi"), "dir");
		const policy = { ...wsWrite, extraRoots: [extra] };
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
		// The same real directory remains protected through its direct extra-root spelling.
		expect(() => assertWriteAllowed(join(extra, "settings.json"), policy)).toThrow(ProtectedPathDenialError);
	});

	it("denies a missing tail through an ancestor symlink into the config directory", () => {
		mkdirSync(join(ws, ".pi"), { recursive: true });
		symlinkSync(join(ws, ".pi"), join(ws, "alias"), "dir");
		expect(() => assertWriteAllowed(join(ws, "alias", "new", "settings.json"), wsWrite)).toThrow(
			ProtectedPathDenialError,
		);
	});
});
