import { basename } from "node:path";

import { describe, expect, it } from "vitest";

import { resolveMxcHelper } from "../../../src/backends/runtime-version";
import { MXC_PROBE_ENTRY, MXC_RUNNER_ENTRY, runMalformedRequestProbe, runMxcEntry } from "../../fixtures/mxc-entry";

function expectRunnerStartupFailure(result: ReturnType<typeof runMxcEntry>, detail: RegExp) {
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(127);
	expect(result.stdout).toBe("");
	expect(result.stderr).toMatch(/^sandbox-mxc-run: /u);
	expect(result.stderr).toMatch(detail);
	expect(result.stderr.trim().split(/\r?\n/u)).toHaveLength(1);
}

describe("standalone MXC entry processes", () => {
	it.each([
		["missing", [], /missing --backend/u],
		["invalid", ["--probe-timeout", "0"], /--probe-timeout must be a positive finite number/u],
	] as const)("reports %s runner arguments as a safe 127 failure", (_name, args, detail) => {
		expectRunnerStartupFailure(runMxcEntry(MXC_RUNNER_ENTRY, [...args]), detail);
	});

	it("reports malformed request stdin through the probe error protocol", () => {
		const result = runMalformedRequestProbe();
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/^sandbox-mxc-probe: .+\r?\n$/u);
		expect(result.stderr).not.toContain("    at ");
	}, 15_000);

	it("resolves unconditional wrappers as the default helper and probe paths", () => {
		const runtime = resolveMxcHelper({
			nodeExecutable: process.execPath,
			runtimeVersions: { node: "26.8.0" },
		}, true);
		expect(runtime).toBeDefined();
		expect(basename(MXC_RUNNER_ENTRY)).toBe("mxc-runner-entry.js");
		expect(basename(MXC_PROBE_ENTRY)).toBe("mxc-probe-entry.js");
		expect(basename(runtime?.runner ?? "")).toBe("mxc-runner-entry.js");
		expect(basename(runtime?.probe ?? "")).toBe("mxc-probe-entry.js");
	});
});
