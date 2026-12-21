// Windows-specific real link coverage. Directory junctions need no elevation, unlike true
// symlinks on this host, so they exercise the same canonicalization and identity paths without
// weakening the POSIX symlink tests in tests/posix.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertWriteAllowed, FenceDenialError, ProtectedPathDenialError } from "../../src/fence";

let dir: string;
let ws: string;
let outside: string;
let temp: string;
let wsWrite: { mode: "workspace-write"; workspaceRoot: string; tempRoot: string };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "fence-win32-"));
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

describe("junction escape resistance", () => {
	it("rejects a target through a junctioned ancestor", () => {
		symlinkSync(outside, join(ws, "link"), "junction");
		expect(() => assertWriteAllowed(join(ws, "link", "newfile.txt"), wsWrite)).toThrow(FenceDenialError);
	});

	it("does not treat a dangling junction as a safe missing target", () => {
		symlinkSync(join(outside, "future-file"), join(ws, "dangling"), "junction");
		expect(() => assertWriteAllowed(join(ws, "dangling"), wsWrite)).toThrow(FenceDenialError);
	});

	it("denies an extra-root junction that points outside the granted roots", () => {
		const extra = mkdtempSync(join(tmpdir(), "fence-win32-extra-"));
		try {
			symlinkSync(outside, join(extra, "escape"), "junction");
			const policy = { ...wsWrite, extraRoots: [extra] };
			expect(() => assertWriteAllowed(join(extra, "escape", "x.txt"), policy)).toThrow(FenceDenialError);
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});
});

describe("project config junction aliases", () => {
	it("denies a missing config root through the real workspace and another alias", () => {
		const workspaceAlias = join(dir, "workspace-alias");
		const anotherAlias = join(dir, "another-workspace-alias");
		symlinkSync(ws, workspaceAlias, "junction");
		symlinkSync(ws, anotherAlias, "junction");
		const policy = { ...wsWrite, workspaceRoot: workspaceAlias };
		expect(existsSync(join(ws, ".pi"))).toBe(false);
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
		expect(() => assertWriteAllowed(join(anotherAlias, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("follows a junction from a workspace alias into the config directory", () => {
		mkdirSync(join(ws, ".pi"), { recursive: true });
		symlinkSync(join(ws, ".pi"), join(ws, "link-to-pi"), "junction");
		expect(() => assertWriteAllowed(join(ws, "link-to-pi", "agents", "x.md"), wsWrite)).toThrow(
			ProtectedPathDenialError,
		);
	});

	it("protects the config root lexically when it is a junction to an allowed extra root", () => {
		const extra = join(dir, "pi-target");
		mkdirSync(extra, { recursive: true });
		symlinkSync(extra, join(ws, ".pi"), "junction");
		const policy = { ...wsWrite, extraRoots: [extra] };
		expect(() => assertWriteAllowed(join(ws, ".pi", "settings.json"), policy)).toThrow(
			ProtectedPathDenialError,
		);
		expect(() => assertWriteAllowed(join(extra, "settings.json"), policy)).toThrow(ProtectedPathDenialError);
	});
});
