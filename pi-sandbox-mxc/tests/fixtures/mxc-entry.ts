import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MXC_RUNTIME_DIR = fileURLToPath(new URL("../../src/runtime/", import.meta.url));
export const MXC_RUNNER_ENTRY = fileURLToPath(new URL("../../src/runtime/mxc-runner-entry.js", import.meta.url));
export const MXC_PROBE_ENTRY = fileURLToPath(new URL("../../src/runtime/mxc-probe-entry.js", import.meta.url));

export interface MxcEntryOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeout?: number;
}

export function runMxcEntry(entry: string, args: string[] = [], input?: string, options: MxcEntryOptions = {}) {
	return spawnSync(process.execPath, [entry, ...args], {
		cwd: options.cwd,
		encoding: "utf8",
		env: options.env,
		input,
		timeout: options.timeout ?? 10_000,
		windowsHide: true,
	});
}

export function runMalformedRequestProbe(entry = MXC_PROBE_ENTRY) {
	return runMxcEntry(entry, ["--backend", "processcontainer", "--request"], "{not-json");
}
