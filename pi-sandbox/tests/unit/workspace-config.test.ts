import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRunnerCache } from "../../src/backends";
import {
	DEFAULT_SANDBOX_CONFIG,
	type SandboxConfig,
	resetSandboxConfigCache,
} from "../../src/config";
import { resetConfigWarningStateForTests } from "../../src/config-warnings";
import { readProjectTrusted, resolveWorkspaceConfig } from "../../src/workspace-config";

let dir: string;
let agentDir: string;
let projectDir: string;
let extraDir: string;

const globalConfig: SandboxConfig = {
	...DEFAULT_SANDBOX_CONFIG,
	mode: "read-only",
	probeTimeoutMs: 1234,
};

function writeSettings(path: string, section: Record<string, unknown>) {
	mkdirSync(path, { recursive: true });
	writeFileSync(
		join(path, "settings.json"),
		JSON.stringify({ extensionSettings: { "pi-sandbox": section } }),
	);
}

function writeGlobal(section: Record<string, unknown> = {}) {
	writeSettings(agentDir, section);
}

function writeProject(section: Record<string, unknown>) {
	writeSettings(join(projectDir, CONFIG_DIR_NAME), section);
}

function resolve(overrides: Partial<Parameters<typeof resolveWorkspaceConfig>[0]> = {}) {
	return resolveWorkspaceConfig({
		cwd: projectDir,
		projectTrusted: true,
		platform: "linux",
		globalConfig,
		...overrides,
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "workspace-config-"));
	agentDir = join(dir, "agent");
	projectDir = join(dir, "project");
	extraDir = join(dir, "project-extra");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(extraDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	resetSandboxConfigCache();
	resetRunnerCache();
	resetConfigWarningStateForTests();
	writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetSandboxConfigCache();
	resetRunnerCache();
	resetConfigWarningStateForTests();
	rmSync(dir, { recursive: true, force: true });
});

describe("readProjectTrusted", () => {
	it("is fail-closed for missing, false, throwing, and true contexts", () => {
		expect(readProjectTrusted({})).toBe(false);
		expect(readProjectTrusted({ isProjectTrusted: () => false })).toBe(false);
		expect(readProjectTrusted({ isProjectTrusted: () => { throw new Error("stale ctx"); } })).toBe(false);
		expect(readProjectTrusted({ isProjectTrusted: () => true })).toBe(true);
	});
});

describe("resolveWorkspaceConfig", () => {
	it("returns global config without probing when the project namespace is absent", () => {
		const probeBwrap = vi.fn(() => true);
		const result = resolve({ hooks: { probeBwrap } });
		expect(result.projectState).toBe("absent");
		expect(result.config.mode).toBe("read-only");
		expect(probeBwrap).not.toHaveBeenCalled();
	});

	it("returns global config without probing when the project is untrusted", () => {
		writeProject({ mode: "workspace-write" });
		const probeBwrap = vi.fn(() => true);
		const result = resolve({ projectTrusted: false, hooks: { probeBwrap } });
		expect(result.projectState).toBe("untrusted");
		expect(result.config.mode).toBe("read-only");
		expect(probeBwrap).not.toHaveBeenCalled();
	});

	it("enables the project layer for bwrap and applies its extra roots", () => {
		writeProject({ mode: "workspace-write", extraWritableDirs: [extraDir] });
		const result = resolve({ selected: { runner: "bwrap", enforcement: "full" } });
		expect(result.projectState).toBe("enabled");
		expect(result.runnerKind).toBe("bwrap");
		expect(result.config.mode).toBe("workspace-write");
		expect(result.config.extraWritableDirs).toEqual([realpathSync.native(extraDir)]);
	});

	it("enables the project layer for seatbelt", () => {
		writeProject({ mode: "workspace-write" });
		const result = resolve({ platform: "darwin", selected: { runner: "seatbelt", enforcement: "full" } });
		expect(result.projectState).toBe("enabled");
		expect(result.config.mode).toBe("workspace-write");
	});

	it("enables the project layer for windows-mxc selected through the Windows chain", () => {
		writeProject({ mode: "workspace-write", extraWritableDirs: [extraDir] });
		const result = resolve({
			platform: "win32",
			hooks: {
				windowsMxcRung: () => ({ node: "C:\\node.exe", runner: "mxc-runner.js", probe: "mxc-probe.js" }),
				windowsMxcProbe: () => ({ usable: true, tier: "base-container", denyPaths: true }),
				windowsAclRung: () => ({ node: "C:\\node.exe", runner: "acl-runner.js" }),
			},
		});
		expect(result.projectState).toBe("enabled");
		expect(result.runnerKind).toBe("windows-mxc");
		expect(result.config.mode).toBe("workspace-write");
		expect(result.config.extraWritableDirs).toEqual([realpathSync.native(extraDir)]);
	});

	it.each([
		["landlock", "partial"],
		["windows-acl", "partial"],
		["unavailable", undefined],
	] as const)("ignores the entire project layer when selected runner is %s", (runner, enforcement) => {
		writeProject({ mode: "danger-full-access", probeTimeoutMs: 1, extraWritableDirs: [extraDir] });
		const selected = runner === "unavailable"
			? { runner: "unavailable" as const }
			: { runner, enforcement };
		const result = resolve({ selected });
		expect(result.projectState).toBe("unsupported");
		expect(result.runnerKind).toBe(runner);
		expect(result.config.mode).toBe("read-only");
		expect(result.config.probeTimeoutMs).toBe(1234);
		expect(result.config.extraWritableDirs).toEqual([]);
	});

	it("accepts the project layer for a global custom bwrap-compatible runner without probing", () => {
		writeGlobal({
			mode: "read-only",
			probeTimeoutMs: 1234,
			runnerCommand: ["custom-runner"],
			runnerFailureSignatures: ["custom: "],
		});
		resetSandboxConfigCache();
		writeProject({ mode: "workspace-write" });
		const probeBwrap = vi.fn(() => false);
		const customGlobal = {
			...globalConfig,
			runnerCommand: ["custom-runner"],
			runnerFailureSignatures: ["custom: "],
		};
		const result = resolve({ globalConfig: customGlobal, hooks: { probeBwrap } });
		expect(result.projectState).toBe("enabled");
		expect(result.runnerKind).toBe("custom");
		expect(result.config.mode).toBe("workspace-write");
		expect(probeBwrap).not.toHaveBeenCalled();
	});

	it("uses the global probe timeout, never a project value, when selecting the runner", () => {
		writeProject({ mode: "workspace-write", probeTimeoutMs: 1 });
		let observedTimeout = 0;
		const result = resolve({
			hooks: {
				probeBwrap: (timeout) => {
					observedTimeout = timeout;
					return true;
				},
			},
		});
		expect(observedTimeout).toBe(1234);
		expect(result.projectState).toBe("enabled");
	});
});
