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
		expect(selectRunner(100, { platform: "freebsd" })).toEqual({ runner: "unavailable" });
	});
	it("caches per platform: another platform's verdict never leaks into the chain under test", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		expect(selectRunner(100, { platform: "linux", probeBwrap })).toEqual({ runner: "bwrap", enforcement: "full" });
		expect(selectRunner(100, { platform: "darwin", probeBwrap })).toEqual({ runner: "seatbelt", enforcement: "full" });
		expect(probeBwrap).toHaveBeenCalledTimes(1);
	});

	it("caches the verdict: a second call does not re-probe", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		selectRunner(100, { platform: "linux", probeBwrap });
		selectRunner(100, { platform: "linux", probeBwrap });
		expect(probeBwrap).toHaveBeenCalledTimes(1);
	});
});

describe("chainFor", () => {
	it("keeps the declared probe order on each platform", () => {
		expect(chainFor("linux").map((backend) => backend.kind)).toEqual(["bwrap", "landlock"]);
		expect(chainFor("darwin").map((backend) => backend.kind)).toEqual(["seatbelt"]);
		expect(chainFor("freebsd")).toEqual([]);
	});
});
