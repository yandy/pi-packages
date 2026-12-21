import { describe, expect, it, vi } from "vitest";
import { chainFor, resetRunnerCache, selectRunner } from "../../../src/backends";

describe("selectRunner", () => {
	it("linux: prefers bwrap when its probe passes", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const probeLandlock = vi.fn(() => "full" as const);
		expect(selectRunner(100, { platform: "linux", probeBwrap, probeLandlock })).toEqual({ runner: "bwrap", enforcement: "full" });
		expect(probeLandlock).not.toHaveBeenCalled();
	});
	it("linux: falls back to landlock, carrying its probe verdict", () => {
		resetRunnerCache();
		expect(selectRunner(100, { platform: "linux", probeBwrap: () => false, probeLandlock: () => "partial" }))
			.toEqual({ runner: "landlock", enforcement: "partial" });
	});
	it("linux: both unusable → unavailable (fail-closed)", () => {
		resetRunnerCache();
		expect(selectRunner(100, { platform: "linux", probeBwrap: () => false, probeLandlock: () => "unusable" }))
			.toEqual({ runner: "unavailable" });
	});
	it("darwin: seatbelt selected without probing", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		expect(selectRunner(100, { platform: "darwin", probeBwrap })).toEqual({ runner: "seatbelt", enforcement: "full" });
		expect(probeBwrap).not.toHaveBeenCalled();
	});
	it("unknown platform: unavailable", () => {
		resetRunnerCache();
		// win32 的可解析与不可解析两条路径见下方（注入 hook）。
		expect(selectRunner(100, { platform: "freebsd" })).toEqual({ runner: "unavailable" });
	});
	it("caches per platform: another platform's verdict never leaks into the chain under test", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const windowsAclRung = vi.fn(() => ({ node: "C:\\node.exe", runner: "C:\\runner.js" }));
		expect(selectRunner(100, { platform: "linux", probeBwrap })).toEqual({ runner: "bwrap", enforcement: "full" });
		expect(selectRunner(100, { platform: "win32", windowsMxcRung: () => undefined, windowsAclRung, probeBwrap })).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(probeBwrap).toHaveBeenCalledTimes(1);
		expect(windowsAclRung).toHaveBeenCalledTimes(1);
	});

	it("caches the verdict: a second call does not re-probe", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		selectRunner(100, { platform: "linux", probeBwrap });
		selectRunner(100, { platform: "linux", probeBwrap });
		expect(probeBwrap).toHaveBeenCalledTimes(1);
	});
});

describe("selectRunner on win32", () => {
	const availability = { node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" };

	it("selects ACL with partial enforcement when the MXC rung is unavailable", () => {
		resetRunnerCache();
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => undefined,
			windowsAclRung: () => availability,
		})).toEqual({
			runner: "windows-acl",
			enforcement: "partial",
		});
	});

	it("reports unavailable when both Windows rungs cannot be resolved", () => {
		resetRunnerCache();
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => undefined,
			windowsAclRung: () => undefined,
		})).toEqual({ runner: "unavailable" });
	});

	it("ACL fallback never consults the other platforms' functional probes", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const probeLandlock = vi.fn(() => "full" as const);
		const hooks = {
			platform: "win32",
			windowsMxcRung: () => undefined,
			windowsAclRung: () => availability,
			probeBwrap,
			probeLandlock,
		};
		expect(selectRunner(5000, hooks)).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(probeBwrap).not.toHaveBeenCalled();
		expect(probeLandlock).not.toHaveBeenCalled();
	});
});

describe("chainFor", () => {
	it("keeps the declared probe order on each platform", () => {
		expect(chainFor("linux").map((backend) => backend.kind)).toEqual(["bwrap", "landlock"]);
		expect(chainFor("darwin").map((backend) => backend.kind)).toEqual(["seatbelt"]);
		expect(chainFor("win32").map((backend) => backend.kind)).toEqual(["windows-mxc", "windows-acl"]);
		expect(chainFor("freebsd")).toEqual([]);
	});
});
