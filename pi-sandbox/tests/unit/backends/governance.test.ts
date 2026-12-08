import { describe, expect, it } from "vitest";
import { backendFor, fenceBackendFor, processBackendFor, resolveGovernance } from "../../../src/backends";

describe("resolveGovernance", () => {
	it("win32 without a custom runner: both sides follow windows-acl", () => {
		const governance = resolveGovernance("win32", null, { runner: "windows-acl", enforcement: "partial" });
		expect(governance.process).toBe(backendFor("windows-acl"));
		expect(governance.fence).toBe(backendFor("windows-acl"));
	});

	it("win32 without a custom runner and no usable runner: both sides still follow the platform's first backend", () => {
		const governance = resolveGovernance("win32", null, { runner: "unavailable" });
		expect(governance.process).toBe(backendFor("windows-acl"));
		expect(governance.fence).toBe(backendFor("windows-acl"));
	});

	it("a custom runner keeps the bwrap rows on both sides, with or without a usable runner", () => {
		for (const selected of [
			{ runner: "unavailable" as const },
			{ runner: "windows-acl" as const, enforcement: "partial" as const },
		]) {
			const governance = resolveGovernance("win32", ["custom-runner"], selected);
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
		expect(fenceBackendFor("win32", ["custom-runner"])).toBe(backendFor("bwrap"));
		expect(processBackendFor("linux", { runner: "unavailable" })).toBe(backendFor("bwrap"));
	});
});
