import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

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

describe("Windows standalone entry aliases", () => {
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
});
