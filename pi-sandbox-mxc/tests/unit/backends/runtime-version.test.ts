import { describe, expect, it } from "vitest";
import { mxcNodeRuntimeSupported } from "../../../src/backends/runtime-version";

describe("Windows MXC Node runtime gate", () => {
	it.each([
		["24.20.9", false],
		["24.21.0", true],
		["v24.22.1", true],
		["25.0.0", false],
		["25.9.0", false],
		["26.7.9", false],
		["26.8.0", true],
		["27.0.0", true],
		["v27.0.0+build.7", true],
		["26.8.0+windows-x64.2026-12", true],
		["24.21.0-pre", false],
		["26.8.0-rc", false],
		["27.0.0-pre", false],
		["28.1.2-pre.1", false],
		["24.21.0-", false],
		["24.21.0+", false],
		["24.21.0+bad..metadata", false],
		["24.21.0+bad_metadata", false],
		["024.21.0", false],
		["24.21", false],
		["not-a-version", false],
		[undefined, false],
	])("accepts only supported inherited-stdio releases: %s", (node, expected) => {
		expect(mxcNodeRuntimeSupported(node)).toBe(expected);
		expect(mxcNodeRuntimeSupported({ node })).toBe(expected);
	});

	it("never accepts Bun, even when its reported Node version passes", () => {
		expect(mxcNodeRuntimeSupported("26.8.0", "1.3.0")).toBe(false);
		expect(mxcNodeRuntimeSupported({ node: "27.0.0", bun: "1.3.0" })).toBe(false);
	});
});
