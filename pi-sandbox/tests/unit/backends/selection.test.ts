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
		expect(selectRunner(100, { platform: "win32", windowsAclRung, probeBwrap })).toEqual({ runner: "windows-acl", enforcement: "partial" });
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

	it("selects the windows rung as a sole candidate with partial enforcement", () => {
		resetRunnerCache();
		expect(selectRunner(5000, { platform: "win32", windowsAclRung: () => availability })).toEqual({
			runner: "windows-acl",
			enforcement: "partial",
		});
	});

	it("reports unavailable when the rung cannot be resolved", () => {
		resetRunnerCache();
		expect(selectRunner(5000, { platform: "win32", windowsAclRung: () => undefined })).toEqual({ runner: "unavailable" });
	});

	it("sole candidate: never consults the functional probes (no spawn at selection time)", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const probeLandlock = vi.fn(() => "full" as const);
		const hooks = { platform: "win32", windowsAclRung: () => availability, probeBwrap, probeLandlock };
		expect(selectRunner(5000, hooks)).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(probeBwrap).not.toHaveBeenCalled();
		expect(probeLandlock).not.toHaveBeenCalled();
	});
});

describe("chainFor", () => {
	it("keeps the declared probe order on each platform", () => {
		expect(chainFor("linux").map((backend) => backend.kind)).toEqual(["bwrap", "landlock"]);
		expect(chainFor("darwin").map((backend) => backend.kind)).toEqual(["seatbelt"]);
		expect(chainFor("win32").map((backend) => backend.kind)).toEqual(["windows-acl"]);
		expect(chainFor("freebsd")).toEqual([]);
	});
});
