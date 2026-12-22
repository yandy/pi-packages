import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveMxcHelper } from "../../../src/backends/runtime-version";
import { safeDetail } from "../../../src/runtime/cli.js";
import { MXC_PROBE_ENTRY, MXC_RUNNER_ENTRY, runMalformedRequestProbe, runMxcEntry } from "../../fixtures/mxc-entry";

function expectRunnerStartupFailure(result: ReturnType<typeof runMxcEntry>, detail: RegExp) {
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(127);
	expect(result.stdout).toBe("");
	expect(result.stderr).toMatch(/^sandbox-mxc-run: /u);
	expect(result.stderr).toMatch(detail);
	expect(result.stderr.trim().split(/\r?\n/u)).toHaveLength(1);
}

const HELPER_CLI_LIFECYCLE = fileURLToPath(new URL("../../fixtures/helper-cli-lifecycle.mjs", import.meta.url));

function expectNoDiagnosticControls(value: string): void {
	expect(value).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
}

describe("bounded helper diagnostics", () => {
	it("removes every C0, DEL and C1 control before collapsing whitespace and bounding length", () => {
		const controls = [
			...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)),
			...Array.from({ length: 33 }, (_, index) => String.fromCharCode(127 + index)),
		].join("");
		const detail = safeDetail(new Error(`  first${controls}\u001b[31msecond\u001b[0m  ${"x".repeat(600)}`));
		expectNoDiagnosticControls(detail);
		expect(detail.startsWith("first [31msecond [0m x")).toBe(true);
		expect(detail.length).toBe(500);
	});

	it("keeps ESC, NUL and CSI sequences out of the runner and probe projection boundary", () => {
		expectNoDiagnosticControls(safeDetail("prefix\u0000\u001b[2J\u009b31msuffix"));
	});
});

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

	it("exits 127 when async main never settles and no handles keep Node alive", () => {
		const result = runMxcEntry(HELPER_CLI_LIFECYCLE);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	it.each([
		["settled", 23, ""],
		["rejected", 127, "sandbox-mxc-test: fixture failure"],
	] as const)("preserves the %s main exit protocol", (mode, status, stderr) => {
		const result = runMxcEntry(HELPER_CLI_LIFECYCLE, [mode]);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(status);
		expect(result.stderr).toContain(stderr);
	});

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
