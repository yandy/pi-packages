import { describe, expect, it } from "vitest";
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
});
