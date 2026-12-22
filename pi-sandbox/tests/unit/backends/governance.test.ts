import { describe, expect, it } from "vitest";
import { backendFor, fenceBackendFor, processBackendFor, resolveGovernance } from "../../../src/backends";

describe("resolveGovernance", () => {
	it("a custom runner keeps the bwrap rows on both sides, with or without a usable runner", () => {
		for (const selected of [
			{ runner: "unavailable" as const },
			{ runner: "landlock" as const, enforcement: "partial" as const },
		]) {
			const governance = resolveGovernance("linux", ["custom-runner"], selected);
			expect(governance.process).toBe(backendFor("bwrap"));
			expect(governance.fence).toBe(backendFor("bwrap"));
		}
	});

	it("linux: the process side is the selected runner, the fence side is the chain's first backend", () => {
		const governance = resolveGovernance("linux", null, { runner: "landlock", enforcement: "partial" });
		expect(governance.process).toBe(backendFor("landlock"));
		expect(governance.fence).toBe(backendFor("bwrap"));
	});

	it("a platform with no backend falls back to the bwrap rows", () => {
		const governance = resolveGovernance("freebsd", null, { runner: "unavailable" });
		expect(governance.process).toBe(backendFor("bwrap"));
		expect(governance.fence).toBe(backendFor("bwrap"));
	});

	it("the fence side resolves without probing, so config loading can call it", () => {
		expect(fenceBackendFor("linux", null)).toBe(backendFor("bwrap"));
		expect(fenceBackendFor("linux", undefined)).toBe(backendFor("bwrap"));
		expect(fenceBackendFor("darwin", null)).toBe(backendFor("seatbelt"));
		expect(fenceBackendFor("linux", ["custom-runner"])).toBe(backendFor("bwrap"));
		expect(processBackendFor("linux", { runner: "unavailable" })).toBe(backendFor("bwrap"));
	});
});
