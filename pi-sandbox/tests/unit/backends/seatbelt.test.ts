import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seatbeltBackend, seatbeltProfileArgs } from "../../../src/backends/seatbelt";
import { prefixOf, readOnly as ro, TEMP, workspaceWrite as wsWrite } from "./helpers";

describe("seatbeltProfileArgs", () => {
	it("read-only: deny file-write* with only the /dev/null sink", () => {
		const args = seatbeltProfileArgs(ro);
		expect(args[0]).toBe("-p");
		expect(args[1]).toContain("(version 1)");
		expect(args[1]).toContain("(allow default)");
		expect(args[1]).toContain("(deny file-write*)");
		expect(args[1]).toContain('(allow file-write* (literal "/dev/null"))');
		expect(args[1]).not.toContain("(subpath");
	});
	it("workspace-write: subpath grants from writableRoots (session temp root included), SBPL-escaped", () => {
		const policy = { mode: "workspace-write" as const, workspaceRoot: `/tmp/q"uo\\te`, tempRoot: TEMP };
		const profile = seatbeltProfileArgs(policy)[1];
		expect(profile).toContain(`(subpath "${TEMP}")`);
		// SBPL 字面量转义：\ → \\ ，" → \"
		expect(profile).toContain(`(subpath "/tmp/q\\"uo\\\\te")`);
	});
	it("每个额外根一条 subpath 授予", () => {
		const profile = seatbeltProfileArgs({ ...wsWrite, extraRoots: ["/srv/x"] })[1];
		expect(profile).toContain('(subpath "/srv/x")');
	});
});

describe("protected project config root", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync.native(mkdtempSync(join(tmpdir(), "seatbelt-protected-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("appends lexical and realpath denies after the write allows", () => {
		const pi = join(dir, CONFIG_DIR_NAME);
		const target = join(dir, "elsewhere");
		mkdirSync(target);
		symlinkSync(target, pi, "dir");
		const profile = seatbeltProfileArgs({
			...wsWrite,
			workspaceRoot: dir,
			protectedProjectRoot: pi,
		})[1];
		expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(pi)}))`);
		expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(realpathSync.native(target))}))`);
		expect(profile.lastIndexOf("(allow file-write*")).toBeLessThan(profile.lastIndexOf("(deny file-write* (subpath"));
	});

	it("denies creation of a missing root with one lexical rule", () => {
		const pi = join(dir, CONFIG_DIR_NAME);
		const profile = seatbeltProfileArgs({ ...wsWrite, workspaceRoot: dir, protectedProjectRoot: pi })[1];
		expect(profile.match(/\(deny file-write\* \(subpath/gu)).toHaveLength(1);
		expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(pi)}))`);
	});

	it("SBPL-escapes the protected root and leaves read-only profiles unchanged", () => {
		const pi = `/tmp/q"uo\\te/${CONFIG_DIR_NAME}`;
		const profile = seatbeltProfileArgs({ ...wsWrite, protectedProjectRoot: pi })[1];
		expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(pi)}))`);
		expect(seatbeltProfileArgs({ ...ro, protectedProjectRoot: pi })).toEqual(seatbeltProfileArgs(ro));
	});
});

describe("seatbeltBackend", () => {
	it("uses the injected sandbox-exec", () => {
		const inv = prefixOf(seatbeltBackend, ro, { seatbeltExec: "/usr/bin/sbx" });
		expect(inv[0]).toBe("/usr/bin/sbx");
		expect(inv[1]).toBe("-p");
	});

	it("has no functional probe: the enforcement is static", () => {
		expect(seatbeltBackend.probe).toBeUndefined();
		expect(seatbeltBackend.enforcement).toBe("full");
	});

	it("accepts the project config layer because it can deny the nested root", () => {
		expect(seatbeltBackend.supportsProjectConfig).toBe(true);
	});
});
