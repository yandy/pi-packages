import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	MXC_PROBE_ENTRY,
	MXC_RUNTIME_DIR,
	MXC_RUNNER_ENTRY,
	runMalformedRequestProbe,
	runMxcEntry,
} from "../fixtures/mxc-entry";

let tempDir: string;
let aliasDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "sandbox-mxc-entry-win32-"));
	aliasDir = join(tempDir, "runtime-alias");
	symlinkSync(MXC_RUNTIME_DIR, aliasDir, "junction");
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe("Windows standalone entry points", () => {
	it("invokes the runner through a directory junction without requiring file-symlink privilege", () => {
		const result = runMxcEntry(join(aliasDir, basename(MXC_RUNNER_ENTRY)));
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/^sandbox-mxc-run: missing --backend\r?\n$/u);
	});

	it("invokes the probe through a directory junction", () => {
		const result = runMalformedRequestProbe(join(aliasDir, basename(MXC_PROBE_ENTRY)));
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/^sandbox-mxc-probe: .+\r?\n$/u);
	}, 15_000);

	it("reports the real host ProcessContainer capability verdict through the standalone probe", () => {
		const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
		const result = runMxcEntry(MXC_PROBE_ENTRY, ["--backend", "processcontainer"], undefined, {
			cwd: tempDir,
			env: {
				HOME: tempDir,
				LOCALAPPDATA: tempDir,
				PATH: [dirname(process.execPath), join(systemRoot, "System32")].join(";"),
				PI_CODING_AGENT_DIR: join(tempDir, "agent"),
				SYSTEMDRIVE: process.env.SystemDrive ?? "C:",
				SYSTEMROOT: systemRoot,
				TEMP: tempDir,
				TMP: tempDir,
				USERPROFILE: tempDir,
			},
			timeout: 20_000,
		});
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout) as Record<string, unknown>;
		expect(report).toMatchObject({ backend: "processcontainer", request: false });
		expect(typeof report.available).toBe("boolean");
		if (report.available === true) {
			expect(report).toMatchObject({
				available: true,
				backendAvailable: true,
				denyPaths: true,
				platformSupported: true,
				tier: "base-container",
			});
		}
	}, 25_000);
});
