import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BackendHooks, resetRunnerCache, selectRunner } from "../../../src/backends";
import {
	mxcNodeRuntimeSupported,
	type MxcNodeRuntimeVersions,
} from "../../../src/backends/windows-runtime";
import {
	parseMxcProbeOutput,
	windowsMxcAvailability,
	windowsMxcBackend,
	windowsMxcRunnerArgv,
} from "../../../src/backends/windows-mxc";
import { readOnly as ro, TEMP, WS, workspaceWrite as wsWrite } from "./helpers";

const NODE = "C:\\node.exe";
const RUNNER = "C:\\pkg\\src\\win32\\mxc-runner.js";
const PROBE = "C:\\pkg\\src\\win32\\mxc-probe.js";
const availability = { node: NODE, runner: RUNNER, probe: PROBE };

const usableJson = JSON.stringify({ available: true, tier: "base-container", denyPaths: true });

const tempDirs: string[] = [];

function makeHelperFiles(probeSource = "process.stdout.write('{\"available\":true,\"tier\":\"base-container\",\"denyPaths\":true}\\n');") {
	const dir = mkdtempSync(join(tmpdir(), "sbx-mxc-rung-"));
	tempDirs.push(dir);
	const runner = join(dir, "mxc-runner.js");
	const probe = join(dir, "mxc-probe.js");
	writeFileSync(runner, "// fake mxc runner\n");
	writeFileSync(probe, probeSource);
	return { node: process.execPath, runner, probe };
}

beforeEach(() => {
	resetRunnerCache();
});

afterEach(() => {
	resetRunnerCache();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mxcNodeRuntimeSupported", () => {
	it.each([
		["24.21.0", true],
		["26.8.0", true],
		["27.0.0", true],
		["24.20.0", false],
		["25.0.0", false],
	])("evaluates Node %s as supported=%s", (node, expected) => {
		expect(mxcNodeRuntimeSupported(node)).toBe(expected);
		expect(mxcNodeRuntimeSupported({ node })).toBe(expected);
	});

	it("rejects Bun even when its Node-reported version meets the gate", () => {
		expect(mxcNodeRuntimeSupported("24.21.0", "1.3.0")).toBe(false);
		expect(mxcNodeRuntimeSupported(undefined, "1.3.0")).toBe(false);
		expect(mxcNodeRuntimeSupported({ node: "26.8.0", bun: "1.3.0" })).toBe(false);
	});
});

describe("parseMxcProbeOutput", () => {
	it("accepts base-container with the deny-path capability", () => {
		expect(parseMxcProbeOutput(usableJson)).toEqual({
			usable: true,
			tier: "base-container",
			denyPaths: true,
		});
		// Also accept the SDK's raw fact name; the helper normally emits the compact `denyPaths` field.
		expect(parseMxcProbeOutput(JSON.stringify({
			tier: "base-container",
			probes: { baseContainerSupportsDenyPaths: true },
		})).usable).toBe(true);
		expect(parseMxcProbeOutput(JSON.stringify({
			available: true,
			tier: "base-container",
			denyPaths: true,
			probes: { baseContainerSupportsDenyPaths: true },
		})).usable).toBe(true);
	});

	it.each([
		["an older tier", JSON.stringify({ available: true, tier: "appcontainer-dacl", denyPaths: true })],
		["missing deny capability", JSON.stringify({ available: true, tier: "base-container" })],
		["deny capability false", JSON.stringify({ available: true, tier: "base-container", denyPaths: false })],
		[
			"contradictory compact/raw deny facts (compact true, raw false)",
			JSON.stringify({
				available: true,
				tier: "base-container",
				denyPaths: true,
				probes: { baseContainerSupportsDenyPaths: false },
			}),
		],
		[
			"contradictory compact/raw deny facts (compact false, raw true)",
			JSON.stringify({
				available: true,
				tier: "base-container",
				denyPaths: false,
				probes: { baseContainerSupportsDenyPaths: true },
			}),
		],
		[
			"non-boolean raw deny fact alongside compact true",
			JSON.stringify({
				available: true,
				tier: "base-container",
				denyPaths: true,
				probes: { baseContainerSupportsDenyPaths: "true" },
			}),
		],
		["a reported probe error", JSON.stringify({ available: true, tier: "base-container", denyPaths: true, error: "native probe failed" })],
		["available false", JSON.stringify({ available: false, detail: "missing DLL" })],
		[
			"available false even with complete tier and deny-path facts",
			JSON.stringify({
				available: false,
				tier: "base-container",
				denyPaths: true,
				probes: { baseContainerSupportsDenyPaths: true },
				detail: "request probe failed",
			}),
		],
		["non-boolean available", JSON.stringify({ available: "false", tier: "base-container", denyPaths: true })],
		["empty output", ""],
		["whitespace output", "  \n"],
		["malformed output", "not json\n"],
		["a JSON scalar", "42"],
		["a JSON array", "[]"],
	])("rejects %s", (_name, stdout) => {
		expect(parseMxcProbeOutput(stdout).usable).toBe(false);
	});
});

describe("windowsMxcAvailability", () => {
	it("requires node, the runner file and the probe file", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-mxc-availability-"));
		tempDirs.push(dir);
		const runner = join(dir, "mxc-runner.js");
		const probe = join(dir, "mxc-probe.js");
		writeFileSync(runner, "// runner\n");
		writeFileSync(probe, "// probe\n");
		const versions: MxcNodeRuntimeVersions = { node: "26.8.0" };
		const hooks: BackendHooks = { nodeExecutable: NODE, windowsMxcRunnerPath: runner, windowsMxcProbePath: probe };

		expect(windowsMxcAvailability(hooks, versions)).toEqual({ node: NODE, runner, probe });
		expect(windowsMxcAvailability({ ...hooks, windowsMxcRunnerPath: join(dir, "missing.js") }, versions)).toBeUndefined();
		expect(windowsMxcAvailability({ ...hooks, windowsMxcProbePath: join(dir, "missing.js") }, versions)).toBeUndefined();
		expect(windowsMxcAvailability({ ...hooks, nodeExecutable: undefined }, versions)).toBeUndefined();
	});

	it("applies the Node runtime gate unless the rung hook is authoritative", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-mxc-runtime-"));
		tempDirs.push(dir);
		const runner = join(dir, "mxc-runner.js");
		const probe = join(dir, "mxc-probe.js");
		writeFileSync(runner, "// runner\n");
		writeFileSync(probe, "// probe\n");
		const hooks: BackendHooks = { nodeExecutable: NODE, windowsMxcRunnerPath: runner, windowsMxcProbePath: probe };

		expect(windowsMxcAvailability(hooks, { node: "24.20.0" })).toBeUndefined();
		expect(windowsMxcAvailability(hooks, { node: "25.0.0" })).toBeUndefined();
		expect(windowsMxcAvailability(hooks, { node: "24.21.0", bun: "1.3.0" })).toBeUndefined();
		expect(windowsMxcAvailability(hooks, { node: "24.21.0" })).toEqual({ node: NODE, runner, probe });
		expect(windowsMxcAvailability({ windowsMxcRung: () => availability }, { node: "24.20.0" })).toEqual(availability);
	});

	it("treats an injected rung result as authoritative, including explicit undefined", () => {
		expect(windowsMxcAvailability({ windowsMxcRung: () => availability })).toEqual(availability);
		expect(windowsMxcAvailability({ windowsMxcRung: () => undefined })).toBeUndefined();
	});
});

describe("windowsMxcRunnerArgv", () => {
	it("emits workspace/temp/mode, every configured writable root and the protected root", () => {
		const policy = {
			...wsWrite,
			extraRoots: ["/srv/a", "/srv/b"],
			protectedProjectRoot: `${WS}/.pi`,
		};
		expect(windowsMxcRunnerArgv(policy, availability)).toEqual([
			NODE,
			RUNNER,
			"--workspace",
			WS,
			"--temp",
			TEMP,
			"--mode",
			"workspace-write",
			"--probe-timeout",
			"5000",
			"--writable",
			"/srv/a",
			"--writable",
			"/srv/b",
			"--protected",
			`${WS}/.pi`,
			"--no-acl-fallback",
		]);
	});

	it("always makes the no-fallback contract explicit alongside --protected and forwards the request timeout", () => {
		const argv = windowsMxcRunnerArgv({
			...wsWrite,
			protectedProjectRoot: `${WS}/.pi`,
			probeTimeoutMs: 1234,
		}, availability);
		expect(argv.slice(-3)).toEqual(["--protected", `${WS}/.pi`, "--no-acl-fallback"]);
		expect(argv.slice(argv.indexOf("--probe-timeout"), argv.indexOf("--probe-timeout") + 2)).toEqual([
			"--probe-timeout", "1234",
		]);
	});

	it("emits neither --writable nor --protected in read-only mode", () => {
		const policy = { ...ro, extraRoots: ["/srv/a"], protectedProjectRoot: `${WS}/.pi` };
		expect(windowsMxcRunnerArgv(policy, availability)).toEqual([
			NODE,
			RUNNER,
			"--workspace",
			WS,
			"--temp",
			TEMP,
			"--mode",
			"read-only",
			"--probe-timeout",
			"5000",
		]);
	});
});

describe("windowsMxcBackend", () => {
	it("prepares the injected rung and fails closed when it is unavailable", () => {
		const prepared = windowsMxcBackend.prepare({ windowsMxcRung: () => availability });
		expect(prepared.ok).toBe(true);
		if (prepared.ok) expect(prepared.argvPrefix(ro)).toEqual(windowsMxcRunnerArgv(ro, availability));
		expect(windowsMxcBackend.prepare({ windowsMxcRung: () => undefined }).ok).toBe(false);
	});

	it("declares MXC enforcement, project-config support, extra roots and failure rules", () => {
		expect(windowsMxcBackend.kind).toBe("windows-mxc");
		expect(windowsMxcBackend.platforms).toEqual(["win32"]);
		expect(windowsMxcBackend.enforcement).toBe("partial");
		expect(windowsMxcBackend.supportsProjectConfig).toBe(true);
		expect(windowsMxcBackend.processExtraRoots).toEqual({ toolStorage: false, configuredDirs: true });
		expect(windowsMxcBackend.fenceExtraRoots).toEqual({ toolStorage: false, configuredDirs: true });
		expect(windowsMxcBackend.denialSignatures).toEqual([
			"access is denied", "access to the path", "permission denied", "operation not permitted",
		]);
		expect(windowsMxcBackend.failureRules).toEqual([{
			allowedExitCodes: [127],
			fatalSignatures: ["windows-mxc-run: ", "windows-acl-run: "],
		}]);
		expect(windowsMxcBackend.discoversGpuDevices).toBe(false);
	});

	it("turns a throwing rung resolver into prepare failure and probe unusable", () => {
		const hooks: BackendHooks = {
			windowsMxcRung: () => {
				throw new Error("native availability exploded");
			},
		};
		expect(windowsMxcBackend.prepare(hooks)).toEqual({
			ok: false,
			detail:
				"win32 mxc runner is not resolvable (unsupported Node runtime, missing runner/probe file, or a node executable)",
		});
		expect(windowsMxcBackend.probe?.(hooks, 100)).toBe("unusable");
	});

	it("uses the injected probe verdict and forwards the timeout", () => {
		const windowsMxcProbe = vi.fn((timeoutMs: number) => ({ usable: true, tier: "base-container", denyPaths: true, detail: String(timeoutMs) }));
		const hooks: BackendHooks = { windowsMxcRung: () => availability, windowsMxcProbe };
		expect(windowsMxcBackend.probe?.(hooks, 4321)).toBe("partial");
		expect(windowsMxcProbe).toHaveBeenCalledWith(4321);
	});

	it("runs the probe helper and rejects nonzero, empty, malformed and timed-out execution", () => {
		const rung = makeHelperFiles();
		const hooks: BackendHooks = { windowsMxcRung: () => rung };
		const probe = (timeoutMs = 5000) => windowsMxcBackend.probe?.(hooks, timeoutMs);

		expect(probe()).toBe("partial");

		writeFileSync(rung.probe, "");
		expect(probe()).toBe("unusable");

		writeFileSync(rung.probe, "console.log('not json')\n");
		expect(probe()).toBe("unusable");

		writeFileSync(rung.probe, "process.exit(17)\n");
		expect(probe()).toBe("unusable");

		writeFileSync(rung.probe, "setInterval(() => {}, 1000)\n");
		expect(probe(100)).toBe("unusable");
	}, 20_000);
});

describe("selectRunner on win32 with MXC", () => {
	const aclAvailability = { node: NODE, runner: "C:\\pkg\\src\\win32\\runner.js" };
	const aclRung = () => aclAvailability;

	it("prefers usable MXC with partial enforcement and never prepares ACL", () => {
		const windowsAclRung = vi.fn(aclRung);
		const windowsMxcProbe = vi.fn(() => ({ usable: true, tier: "base-container", denyPaths: true }));
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => availability,
			windowsMxcProbe,
			windowsAclRung,
		})).toEqual({ runner: "windows-mxc", enforcement: "partial" });
		expect(windowsMxcProbe).toHaveBeenCalledWith(5000);
		expect(windowsAclRung).not.toHaveBeenCalled();
	});

	it.each([
		["an unusable host probe", { usable: false, tier: "appcontainer-dacl", denyPaths: true }],
		["a probe exception", undefined],
	])("falls back to ACL after %s", (_name, verdict) => {
		const windowsAclRung = vi.fn(aclRung);
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => availability,
			windowsMxcProbe: () => {
				if (verdict === undefined) throw new Error("native load failed");
				return verdict;
			},
			windowsAclRung,
		})).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(windowsAclRung).toHaveBeenCalled();
	});

	it("falls back to ACL when the MXC rung cannot be resolved", () => {
		const windowsMxcProbe = vi.fn(() => ({ usable: true }));
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => undefined,
			windowsMxcProbe,
			windowsAclRung: aclRung,
		})).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(windowsMxcProbe).not.toHaveBeenCalled();
	});

	it("returns unavailable only after both Windows rungs fail", () => {
		expect(selectRunner(5000, {
			platform: "win32",
			windowsMxcRung: () => undefined,
			windowsAclRung: () => undefined,
		})).toEqual({ runner: "unavailable" });
	});
});
