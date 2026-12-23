import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend, BackendHooks } from "../../src/backends";
import {
	DEFAULT_SANDBOX_CONFIG,
	type SandboxConfig,
	getSandboxConfig,
	getWorkspaceSandboxConfig,
	resetSandboxConfigCache,
} from "../../src/config";
import { resetConfigWarningStateForTests, takeConfigWarnings } from "../../src/config-warnings";
import { readProjectTrusted, resolveWorkspaceConfig } from "../../src/workspace-config";

let dir: string;
let agentDir: string;
let projectDir: string;
let extraDir: string;

const INVALID_PROBE_TIMEOUT_JSON = [
	["zero", "0"],
	["negative", "-1"],
	["string", JSON.stringify("100")],
	["Infinity", "1e400"],
] as const;

const MERGED_MXC_MATRIX: ReadonlyArray<{
	name: string;
	project: Record<string, unknown>;
	expectedTimeoutMs: number;
	expectedInvalidMxcWarnings: number;
}> = [
	{
		name: "project has no mxc",
		project: { mode: "read-only" },
		expectedTimeoutMs: 2500,
		expectedInvalidMxcWarnings: 0,
	},
	{
		name: "project mxc has only a future key",
		project: { mxc: { futureKey: true } },
		expectedTimeoutMs: 2500,
		expectedInvalidMxcWarnings: 0,
	},
	{
		name: "project mxc is null",
		project: { mxc: null },
		expectedTimeoutMs: 1234,
		expectedInvalidMxcWarnings: 0,
	},
	{
		name: "project mxc probeTimeoutMs is null",
		project: { mxc: { probeTimeoutMs: null } },
		expectedTimeoutMs: 5000,
		expectedInvalidMxcWarnings: 0,
	},
	{
		name: "project mxc is a string",
		project: { mxc: "invalid" },
		expectedTimeoutMs: 1234,
		expectedInvalidMxcWarnings: 1,
	},
];

const globalConfig: SandboxConfig = {
	...DEFAULT_SANDBOX_CONFIG,
	mode: "read-only",
	probeTimeoutMs: 1234,
};

function writeSettings(path: string, section: Record<string, unknown>, namespace = "pi-sandbox"): void {
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "settings.json"), JSON.stringify({ extensionSettings: { [namespace]: section } }));
}

function writeGlobal(section: Record<string, unknown> = {}): void {
	writeSettings(agentDir, section);
}

function writeProject(section: Record<string, unknown>, namespace?: string): void {
	writeSettings(join(projectDir, CONFIG_DIR_NAME), section, namespace);
}

function writeProjectProbeLiteral(probeTimeoutMs: string): void {
	const path = join(projectDir, CONFIG_DIR_NAME);
	mkdirSync(path, { recursive: true });
	writeFileSync(
		join(path, "settings.json"),
		`{"extensionSettings":{"pi-sandbox":{"mode":"read-only","probeTimeoutMs":${probeTimeoutMs},"extraWritableDirs":[${JSON.stringify(extraDir)}]}}}`,
	);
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

function probedBackendHooks(
	platform: NodeJS.Platform,
	backend: Backend,
	probe: NonNullable<BackendHooks["probe"]> = () => ({ usable: true }),
) {
	const hooks: BackendHooks = {
		platform,
		nodeExecutable: process.execPath,
		runnerPath: join(dir, "selection-mxc-runner.js"),
		probePath: join(dir, "selection-mxc-probe.js"),
		runtimeVersions: { node: "26.8.0" },
		existsSync: () => true,
		probe,
	};
	return { hooks, probe, backend };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-workspace-config-"));
	agentDir = join(dir, "agent");
	projectDir = join(dir, "project");
	extraDir = join(dir, "project-extra");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(extraDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	resetSandboxConfigCache();
	resetConfigWarningStateForTests();
	writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetSandboxConfigCache();
	resetConfigWarningStateForTests();
	rmSync(dir, { recursive: true, force: true });
});

describe("readProjectTrusted", () => {
	it("fails closed for missing, false, and throwing host trust contexts", () => {
		expect(readProjectTrusted({})).toBe(false);
		expect(readProjectTrusted({ isProjectTrusted: () => false })).toBe(false);
		expect(
			readProjectTrusted({
				isProjectTrusted: () => {
					throw new Error("stale ctx");
				},
			}),
		).toBe(false);
		expect(readProjectTrusted({ isProjectTrusted: () => true })).toBe(true);
	});
});

describe("resolveWorkspaceConfig", () => {
	it("returns global config without probing when the project namespace is absent", () => {
		const probe = vi.fn(() => ({ usable: true }));
		const result = resolve({ hooks: { probe } });
		expect(result.projectState).toBe("absent");
		expect(result.config.mode).toBe("read-only");
		expect(probe).not.toHaveBeenCalled();
	});

	it("ignores only the MXC package namespace in project settings", () => {
		writeProject({ mode: "danger-full-access" }, "pi-sandbox-mxc");
		const result = resolve({ selected: { runner: "bubblewrap", enforcement: "partial" } });
		expect(result.projectState).toBe("absent");
		expect(result.config.mode).toBe("read-only");
	});

	it("returns global config without probing when the project is untrusted", () => {
		writeProject({ mode: "danger-full-access", runnerCommand: ["not-executed"], probeTimeoutMs: 0 });
		const probe = vi.fn(() => ({ usable: true }));
		const result = resolve({ projectTrusted: false, hooks: { probe } });
		expect(result.projectState).toBe("untrusted");
		expect(result.config).toBe(globalConfig);
		expect(probe).not.toHaveBeenCalled();
		expect(takeConfigWarnings()).toEqual([]);
	});

	it.each([
		["win32", "processcontainer"],
		["linux", "bubblewrap"],
		["darwin", "seatbelt"],
	] as const)("enables trusted project config for selected and capable %s", (platform, runner) => {
		writeProject({ mode: "workspace-write", extraWritableDirs: [extraDir] });
		const result = resolve({ platform, selected: { runner, enforcement: "partial" } });
		expect(result.projectState).toBe("enabled");
		expect(result.runnerKind).toBe(runner);
		expect(result.config.mode).toBe("workspace-write");
		expect(result.config.extraWritableDirs).toEqual([realpathSync.native(extraDir)]);
	});

	it("selects globally for admission, then reselects with a changed effective project timeout", () => {
		writeProject({ mode: "workspace-write", probeTimeoutMs: 1 });
		const probe = vi.fn((backend: Backend, timeoutMs: number) => {
			expect(backend).toBe("bubblewrap");
			return { usable: true, detail: `probe ${timeoutMs}` };
		});
		const { hooks } = probedBackendHooks("linux", "bubblewrap", probe);
		const result = resolve({ hooks });
		expect(probe).toHaveBeenCalledTimes(2);
		expect(probe).toHaveBeenNthCalledWith(1, "bubblewrap", 1234);
		expect(probe).toHaveBeenNthCalledWith(2, "bubblewrap", 1);
		expect(result.projectState).toBe("enabled");
		expect(result.runnerKind).toBe("bubblewrap");
		expect(result.selected).toEqual({ runner: "bubblewrap", enforcement: "partial", detail: "probe 1" });
		expect(result.config.mode).toBe("workspace-write");
		expect(result.config.probeTimeoutMs).toBe(1);
	});

	it("returns the effective-timeout selection for a trusted project mxc.probeTimeoutMs override", () => {
		writeProject({ mode: "workspace-write", mxc: { probeTimeoutMs: 2500 }, extraWritableDirs: [extraDir] });
		const probe = vi.fn((backend: Backend, timeoutMs: number) => {
			expect(backend).toBe("bubblewrap");
			return { usable: true, detail: `probe ${timeoutMs}` };
		});
		const { hooks } = probedBackendHooks("linux", "bubblewrap", probe);
		const result = resolve({ hooks });
		expect(probe).toHaveBeenCalledTimes(2);
		expect(probe).toHaveBeenNthCalledWith(1, "bubblewrap", 1234);
		expect(probe).toHaveBeenNthCalledWith(2, "bubblewrap", 2500);
		expect(result.projectState).toBe("enabled");
		expect(result.selected).toEqual({ runner: "bubblewrap", enforcement: "partial", detail: "probe 2500" });
		expect(result.config).toEqual({
			mode: "workspace-write",
			probeTimeoutMs: 2500,
			extraWritableDirs: [realpathSync.native(extraDir)],
		});
		expect(result.config).not.toHaveProperty("mxc");
		expect(takeConfigWarnings()).toEqual([]);
	});

	it("reuses the global verdict when trusted project mxc has no own probeTimeoutMs", () => {
		writeProject({ mode: "workspace-write", mxc: { futureKey: true } });
		const selected = { runner: "bubblewrap", enforcement: "partial", detail: "global verdict" } as const;
		const probe = vi.fn(() => ({ usable: true }));
		const { hooks } = probedBackendHooks("linux", "bubblewrap", probe);
		const result = resolve({ selected, hooks });
		expect(result.projectState).toBe("enabled");
		expect(result.config.probeTimeoutMs).toBe(1234);
		expect(result.selected).toBe(selected);
		expect(probe).not.toHaveBeenCalled();
		expect(takeConfigWarnings()).toEqual([]);
	});

	it.each(MERGED_MXC_MATRIX)(
		"uses the real global/project JSON merge: $name",
		({ project, expectedTimeoutMs, expectedInvalidMxcWarnings }) => {
			writeGlobal({ mode: "read-only", probeTimeoutMs: 1234, mxc: { probeTimeoutMs: 2500 } });
			writeProject(project);
			// Each table row must validate its own workspace load instead of reusing an earlier cache entry.
			resetSandboxConfigCache();
			resetConfigWarningStateForTests();

			const { hooks } = probedBackendHooks("linux", "bubblewrap");
			const result = resolve({ selected: { runner: "bubblewrap", enforcement: "partial" }, hooks });

			expect(result.projectState).toBe("enabled");
			expect(result.config.probeTimeoutMs).toBe(expectedTimeoutMs);
			const warnings = takeConfigWarnings();
			expect(warnings.filter((message) => message.includes("invalid mxc"))).toHaveLength(
				expectedInvalidMxcWarnings,
			);
			if (expectedInvalidMxcWarnings === 0) {
				expect(warnings).toEqual([]);
			} else {
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toMatch(/invalid mxc/u);
			}
		},
	);

	it("does not read or warn about mxc in an untrusted project", () => {
		writeProject({ mode: "danger-full-access", probeTimeoutMs: 0, mxc: "not-an-object" });
		const result = resolve({
			projectTrusted: false,
			selected: { runner: "bubblewrap", enforcement: "partial" },
		});
		expect(result.projectState).toBe("untrusted");
		expect(result.config).toBe(globalConfig);
		expect(takeConfigWarnings()).toEqual([]);
	});

	it("caches the nested override with the workspace key and warns only once", () => {
		writeProject({ mode: "read-only", mxc: { probeTimeoutMs: 0 } });
		const trusted = {
			cwd: projectDir,
			projectTrusted: true,
			projectLayerAllowed: true,
			platform: "linux",
		} as const;
		const first = getWorkspaceSandboxConfig(trusted);
		expect(first.probeTimeoutMs).toBe(5000);
		const globalSource = `${join(agentDir, "settings.json")}#extensionSettings.pi-sandbox`;
		const projectSource = `${join(projectDir, CONFIG_DIR_NAME, "settings.json")}#extensionSettings.pi-sandbox`;
		expect(takeConfigWarnings()).toEqual([
			`sandbox: invalid probeTimeoutMs in effective merged settings from ${globalSource} and ${projectSource}.mxc.probeTimeoutMs, falling back to 5000`,
		]);

		const second = getWorkspaceSandboxConfig(trusted);
		expect(second).toBe(first);
		expect(takeConfigWarnings()).toEqual([]);

		const untrusted = getWorkspaceSandboxConfig({
			...trusted,
			projectTrusted: false,
			projectLayerAllowed: false,
		});
		expect(untrusted.probeTimeoutMs).toBe(1234);
		expect(takeConfigWarnings()).toEqual([]);
	});

	it("marks an unavailable selection unsupported and ignores the entire project namespace", () => {
		writeProject({
			mode: "danger-full-access",
			probeTimeoutMs: 0,
			mxc: { probeTimeoutMs: 0 },
			runnerCommand: { malformed: true },
			extraWritableDirs: [extraDir],
		});
		const result = resolve({ selected: { runner: "unavailable" } });
		expect(result.projectState).toBe("unsupported");
		expect(result.runnerKind).toBe("unavailable");
		expect(result.config).toMatchObject({ mode: "read-only", probeTimeoutMs: 1234, extraWritableDirs: [] });
		const warningText = takeConfigWarnings().join("\n");
		expect(warningText).toMatch(/project extensionSettings\.pi-sandbox/u);
		expect(warningText).toMatch(/ignored/u);
		expect(warningText).not.toMatch(/runnerCommand.*ignored.*runnerFailureSignatures/u);
		expect(warningText).not.toMatch(/invalid probeTimeoutMs/u);
	});

	it("does not let a project danger-full-access value bootstrap an unavailable backend", () => {
		writeProject({ mode: "danger-full-access" });
		const probe = vi.fn(() => ({ usable: false }));
		const { hooks } = probedBackendHooks("linux", "bubblewrap", probe);
		const result = resolve({ hooks });
		expect(probe).toHaveBeenCalledOnce();
		expect(result.projectState).toBe("unsupported");
		expect(result.config.mode).toBe("read-only");
	});

	it("rejects a selection that does not belong to the current platform backend", () => {
		writeProject({ mode: "danger-full-access" });
		const result = resolve({ platform: "linux", selected: { runner: "processcontainer", enforcement: "partial" } });
		expect(result.projectState).toBe("unsupported");
		expect(result.config.mode).toBe("read-only");
	});

	it("replaces global roots rather than concatenating trusted project roots", () => {
		const globalExtra = join(dir, "global-extra");
		mkdirSync(globalExtra);
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1234, extraWritableDirs: [globalExtra] });
		writeProject({ mode: "workspace-write", extraWritableDirs: [extraDir] });
		const result = resolve({ selected: { runner: "bubblewrap", enforcement: "partial" } });
		expect(result.config.extraWritableDirs).toEqual([realpathSync.native(extraDir)]);
	});

	it.each(INVALID_PROBE_TIMEOUT_JSON)(
		"keeps accepted project read-only with invalid probeTimeoutMs %s",
		(_label, probeTimeoutMs) => {
			writeGlobal({ mode: "workspace-write", probeTimeoutMs: 1234 });
			writeProjectProbeLiteral(probeTimeoutMs);
			const { hooks } = probedBackendHooks("linux", "bubblewrap");
			const result = resolve({
				selected: { runner: "bubblewrap", enforcement: "partial" },
				globalConfig: { ...DEFAULT_SANDBOX_CONFIG, probeTimeoutMs: 1234 },
				hooks,
			});
			expect(result.projectState).toBe("enabled");
			expect(result.config).toEqual({
				mode: "read-only",
				probeTimeoutMs: 5000,
				extraWritableDirs: [realpathSync.native(extraDir)],
			});
			const warningText = takeConfigWarnings().join("\n");
			expect(warningText).toMatch(/invalid probeTimeoutMs/u);
			expect(warningText).not.toMatch(/falling back to defaults/u);
		},
	);

	it("never executes or routes selection through a non-empty shared runnerCommand", () => {
		const marker = join(dir, "custom-runner-executed");
		writeGlobal({
			mode: "read-only",
			probeTimeoutMs: 1234,
			extraWritableDirs: [extraDir],
			runnerCommand: [
				process.execPath,
				"-e",
				`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed")`,
			],
			runnerFailureSignatures: ["custom runner failure"],
		});
		resetSandboxConfigCache();
		const loadedGlobal = getSandboxConfig();
		expect(loadedGlobal).toMatchObject({ mode: "read-only", extraWritableDirs: [realpathSync.native(extraDir)] });
		expect(loadedGlobal).not.toHaveProperty("runnerCommand");
		expect(loadedGlobal).not.toHaveProperty("runnerFailureSignatures");
		takeConfigWarnings();
		writeProject({ mode: "workspace-write", probeTimeoutMs: 1 });
		const spawnSync = vi.fn();
		const { hooks, probe } = probedBackendHooks("linux", "bubblewrap", vi.fn(() => ({ usable: true })));
		const result = resolve({ globalConfig: loadedGlobal, hooks: { ...hooks, spawnSync: spawnSync as never } });

		expect(probe).toHaveBeenCalledTimes(2);
		expect(probe).toHaveBeenNthCalledWith(1, "bubblewrap", 1234);
		expect(probe).toHaveBeenNthCalledWith(2, "bubblewrap", 1);
		expect(result.runnerKind).toBe("bubblewrap");
		expect(result.runnerKind).not.toBe("custom");
		expect(result.config).not.toHaveProperty("runnerCommand");
		expect(result.config).not.toHaveProperty("runnerFailureSignatures");
		expect(result.config.mode).toBe("workspace-write");
		expect(spawnSync).not.toHaveBeenCalled();
		expect(existsSync(marker)).toBe(false);
	});

	it("keeps trusted project danger-full-access out of global and other workspace reads", () => {
		const otherProject = join(dir, "other-project");
		mkdirSync(otherProject);
		writeProject({ mode: "danger-full-access" });

		const enabledA = resolve({ selected: { runner: "bubblewrap", enforcement: "partial" } });
		expect(enabledA.projectState).toBe("enabled");
		expect(enabledA.config.mode).toBe("danger-full-access");

		// @ts-expect-error Global reads reject project selectors; runtime callers must also be ignored.
		getSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true });
		const globalAfterA = getSandboxConfig();
		expect(globalAfterA.mode).toBe("read-only");

		const untrustedB = resolve({ cwd: otherProject, projectTrusted: false, globalConfig: globalAfterA });
		expect(untrustedB.projectState).toBe("untrusted");
		expect(untrustedB.config.mode).toBe("read-only");
		expect(
			getWorkspaceSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true }).mode,
		).toBe("danger-full-access");
		expect(
			getWorkspaceSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: false }).mode,
		).toBe("read-only");
		expect(
			getWorkspaceSandboxConfig({ cwd: otherProject, projectTrusted: false, projectLayerAllowed: true }).mode,
		).toBe("read-only");
	});

	it("uses the isolated agent directory for the trusted project SettingsManager read", () => {
		writeProject({ mode: "workspace-write" });
		const createSpy = vi.spyOn(SettingsManager, "create");
		try {
			resolve({ selected: { runner: "bubblewrap", enforcement: "partial" } });
			expect(createSpy).toHaveBeenCalledWith(projectDir, agentDir, { projectTrusted: true });
			expect(createSpy.mock.calls.every(([, settingsAgentDir]) => settingsAgentDir === agentDir)).toBe(true);
		} finally {
			createSpy.mockRestore();
		}
	});
});
