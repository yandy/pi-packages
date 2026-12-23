import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_SANDBOX_CONFIG,
	getSandboxConfig,
	getWorkspaceSandboxConfig,
	hasProjectSandboxConfig,
	loadSandboxConfig,
	loadSandboxConfigParts,
	resetSandboxConfigCache,
	validateSandboxConfig,
} from "../../src/config";
import { resetConfigWarningStateForTests, setConfigWarningSink, takeConfigWarnings } from "../../src/config-warnings";

let dir: string;
let agentDir: string;
let projectDir: string;
let sandboxSettings: Record<string, unknown> = {};
let warnings: string[] = [];

const INVALID_PROBE_TIMEOUT_JSON = [
	["zero", "0"],
	["negative", "-1"],
	["string", JSON.stringify("100")],
	["Infinity", "1e400"],
] as const;

function warned(): string {
	return warnings.join("\n");
}

function settingsPath(): string {
	return join(agentDir, "settings.json");
}

function writeSettingsRoot(root: unknown): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(settingsPath(), typeof root === "string" ? root : JSON.stringify(root));
}

function writeGlobal(value: Record<string, unknown>): void {
	sandboxSettings = { ...value };
	writeSettingsRoot({ extensionSettings: { "pi-sandbox": sandboxSettings } });
}

function writeGlobalProbeLiteral(probeTimeoutMs: string, extraWritableDir: string): void {
	writeSettingsRoot(
		`{"extensionSettings":{"pi-sandbox":{"mode":"read-only","probeTimeoutMs":${probeTimeoutMs},"extraWritableDirs":[${JSON.stringify(extraWritableDir)}]}}}`,
	);
}

function writeProject(value: Record<string, unknown>, cwd = projectDir): void {
	mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(
		join(cwd, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({ extensionSettings: { "pi-sandbox": value } }),
	);
}

function writeWritable(value: unknown): void {
	sandboxSettings.extraWritableDirs = value;
	writeSettingsRoot({ extensionSettings: { "pi-sandbox": sandboxSettings } });
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-config-"));
	agentDir = join(dir, "agent");
	projectDir = join(dir, "project");
	mkdirSync(projectDir, { recursive: true });
	sandboxSettings = {};
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	resetConfigWarningStateForTests();
	resetSandboxConfigCache();
	warnings = [];
	setConfigWarningSink((message) => warnings.push(message));
});

afterEach(() => {
	resetConfigWarningStateForTests();
	resetSandboxConfigCache();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("shared sandbox settings", () => {
	it("uses defaults when no settings files exist", () => {
		expect(loadSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(DEFAULT_SANDBOX_CONFIG).toEqual({
			mode: "workspace-write",
			probeTimeoutMs: 5000,
			extraWritableDirs: [],
		});
	});

	it("reads only extensionSettings.pi-sandbox, never the MXC package namespace", () => {
		writeSettingsRoot({
			extensionSettings: {
				"pi-sandbox": { mode: "read-only", probeTimeoutMs: 1234 },
				"pi-sandbox-mxc": { mode: "danger-full-access", probeTimeoutMs: 1 },
			},
		});
		expect(loadSandboxConfig()).toMatchObject({ mode: "read-only", probeTimeoutMs: 1234 });
	});

	it("keeps shared mode and roots while warning once and ignoring both runner fields", () => {
		const existingDir = join(dir, "existing-dir");
		mkdirSync(existingDir);
		writeGlobal({
			mode: "read-only",
			runnerCommand: ["definitely-not-an-mxc-runner"],
			runnerFailureSignatures: { arbitrary: "shape" },
			extraWritableDirs: [existingDir],
		});

		const cfg = loadSandboxConfig({ cwd: projectDir, projectTrusted: false });

		expect(cfg.mode).toBe("read-only");
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(existingDir)]);
		expect(cfg).not.toHaveProperty("runnerCommand");
		expect(cfg).not.toHaveProperty("runnerFailureSignatures");
		expect(warnings).toHaveLength(1);
		expect(warned()).toContain("runnerCommand");
		expect(warned()).toContain("runnerFailureSignatures");
		expect(warned()).toContain("ignored");
	});

	it.each([
		["runnerCommand only", { runnerCommand: "not-an-array" }],
		["runnerFailureSignatures only", { runnerFailureSignatures: [""] }],
		["unpaired null and value", { runnerCommand: null, runnerFailureSignatures: 42 }],
		["objects and booleans", { runnerCommand: { exec: "ignored" }, runnerFailureSignatures: false }],
	] as const)("does not validate or spread runner field failures: %s", (_label, runnerFields) => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1234, ...runnerFields });
		expect(loadSandboxConfig()).toEqual({
			mode: "read-only",
			probeTimeoutMs: 1234,
			extraWritableDirs: [],
		});
		expect(warnings.filter((message) => message.includes("runnerCommand"))).toHaveLength(1);
		expect(warned()).not.toMatch(/falling back to defaults/u);
	});

	it("treats absent and literal null runner fields as absent", () => {
		writeGlobal({ mode: "read-only", runnerCommand: null, runnerFailureSignatures: null });
		expect(loadSandboxConfig().mode).toBe("read-only");
		expect(warnings).toEqual([]);
	});

	it("does not read or validate an untrusted project namespace", () => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1000 });
		writeProject({
			mode: "danger-full-access",
			runnerCommand: ["project-runner"],
			probeTimeoutMs: 0,
			extraWritableDirs: [projectDir],
		});
		const cfg = loadSandboxConfig({ cwd: projectDir, projectTrusted: false, projectLayerAllowed: true });
		expect(cfg).toEqual({ ...DEFAULT_SANDBOX_CONFIG, mode: "read-only", probeTimeoutMs: 1000 });
		expect(warnings).toEqual([]);
	});

	it("creates SettingsManager with global-only trust when no trusted project was requested", () => {
		const createSpy = vi.spyOn(SettingsManager, "create");
		try {
			loadSandboxConfig({ cwd: projectDir });
			expect(createSpy).toHaveBeenCalledExactlyOnceWith(projectDir, agentDir, { projectTrusted: false });
		} finally {
			createSpy.mockRestore();
		}
	});

	it("leaves corrupt or non-object settings to the host and receives defaults", () => {
		for (const content of ["{broken", "5", "[1,2]", '"workspace-write"', "true", "null"]) {
			writeSettingsRoot(content);
			expect(loadSandboxConfig(), content).toEqual(DEFAULT_SANDBOX_CONFIG);
		}
		expect(warnings).toEqual([]);
	});
});

describe("field validation and fail-safe loading", () => {
	it("warns and falls back for invalid mode", () => {
		writeGlobal({ mode: "yolo" });
		expect(loadSandboxConfig()).toMatchObject({ mode: "workspace-write" });
		expect(warned()).toMatch(/invalid mode/u);
		expect(warned()).toContain("extensionSettings.pi-sandbox");
	});

	it("legacy toolStorage is ignored as an unknown field without a config property or warning", () => {
		const config = validateSandboxConfig({ toolStorage: "false" }, "test");
		expect(config).not.toHaveProperty("toolStorage");
		expect(warnings).toEqual([]);
	});

	it.each(INVALID_PROBE_TIMEOUT_JSON)(
		"keeps global read-only with invalid probeTimeoutMs %s",
		(_label, probeTimeoutMs) => {
			const extra = join(dir, "valid-extra");
			mkdirSync(extra);
			writeGlobalProbeLiteral(probeTimeoutMs, extra);

			const cfg = getSandboxConfig();

			expect(cfg).toEqual({
				mode: "read-only",
				probeTimeoutMs: 5000,
				extraWritableDirs: [realpathSync.native(extra)],
			});
			expect(warned()).toMatch(/invalid probeTimeoutMs/u);
			expect(warned()).not.toMatch(/falling back to defaults/u);
		},
	);

	it("reports invalid probe values as a successful field-scoped fallback without losing roots", () => {
		const extra = join(dir, "parts-extra");
		mkdirSync(extra);
		writeGlobal({ probeTimeoutMs: 0, extraWritableDirs: [extra] });
		const parts = loadSandboxConfigParts();
		expect(parts.ok).toBe(true);
		if (!parts.ok) return;
		expect(parts.core).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(parts.extraWritableDirs).toEqual([realpathSync.native(extra)]);
		expect(warned()).toMatch(/invalid probeTimeoutMs/u);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "100"])(
		"warns and uses 5000 for invalid probeTimeoutMs %s without discarding valid core fields",
		(probeTimeoutMs) => {
			expect(validateSandboxConfig({ mode: "read-only", probeTimeoutMs }, "test")).toEqual({
				mode: "read-only",
				probeTimeoutMs: 5000,
				extraWritableDirs: [],
			});
			expect(warnings).toHaveLength(1);
			expect(warned()).toMatch(/invalid probeTimeoutMs/u);
		},
	);

	it.each(["missing", "null"] as const)("silently uses 5000 for a %s probeTimeoutMs", (kind) => {
		const raw: Record<string, unknown> = { mode: "read-only" };
		if (kind === "null") raw.probeTimeoutMs = null;
		expect(validateSandboxConfig(raw, "test").probeTimeoutMs).toBe(5000);
		expect(warnings).toEqual([]);
		expect(validateSandboxConfig({ probeTimeoutMs: 100 }, "test").probeTimeoutMs).toBe(100);
	});

	it("caches the field-scoped probe fallback and warns only once", () => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 0 });
		const expected = { ...DEFAULT_SANDBOX_CONFIG, mode: "read-only" } as const;
		expect(getSandboxConfig()).toEqual(expected);
		expect(getSandboxConfig()).toEqual(expected);
		expect(warnings).toHaveLength(1);
		expect(warned()).toMatch(/invalid probeTimeoutMs/u);
	});

	it("fails closed to read-only on an unexpected core validation error", () => {
		const createSpy = vi.spyOn(SettingsManager, "create").mockReturnValue({
			getGlobalSettings: () => ({ extensionSettings: { "pi-sandbox": { mode: 1n } } }),
		} as unknown as SettingsManager);
		try {
			expect(getSandboxConfig()).toEqual({ ...DEFAULT_SANDBOX_CONFIG, mode: "read-only" });
			expect(warned()).toMatch(/falling back to read-only/u);
		} finally {
			createSpy.mockRestore();
		}
	});
});

describe("mxc probeTimeoutMs override", () => {
	it("uses mxc.probeTimeoutMs as the flat effective value without exposing mxc", () => {
		writeGlobal({
			mode: "read-only",
			probeTimeoutMs: 1000,
			mxc: { probeTimeoutMs: 2500, futureKey: { enabled: true } },
		});
		expect(loadSandboxConfig()).toEqual({
			mode: "read-only",
			probeTimeoutMs: 2500,
			extraWritableDirs: [],
		});
		expect(warnings).toEqual([]);
	});

	it.each([
		["mxc absent", undefined],
		["mxc null", null],
		["empty mxc", {}],
		["unknown mxc keys only", { futureKey: true }],
	] as const)("falls back to the root probeTimeoutMs when %s", (_label, mxc) => {
		const section: Record<string, unknown> = { mode: "read-only", probeTimeoutMs: 1000 };
		if (mxc !== undefined) section.mxc = mxc;
		writeGlobal(section);
		expect(loadSandboxConfig().probeTimeoutMs).toBe(1000);
		expect(warnings).toEqual([]);
	});

	it("treats an explicit null nested probeTimeoutMs as the silent default instead of the root value", () => {
		writeGlobal({ probeTimeoutMs: 1000, mxc: { probeTimeoutMs: null } });
		expect(loadSandboxConfig().probeTimeoutMs).toBe(5000);
		expect(warnings).toEqual([]);
	});

	it.each(["0", "-1", '"100"', "1e400"])(
		"warns and uses 5000 for invalid nested probeTimeoutMs %s while retaining mode and roots",
		(literal) => {
			const extra = join(dir, "mxc-invalid-extra");
			mkdirSync(extra);
			writeSettingsRoot(
				`{"extensionSettings":{"pi-sandbox":{"mode":"read-only","probeTimeoutMs":1000,"extraWritableDirs":[${JSON.stringify(extra)}],"mxc":{"probeTimeoutMs":${literal},"futureKey":true}}}}`,
			);
			expect(getSandboxConfig()).toEqual({
				mode: "read-only",
				probeTimeoutMs: 5000,
				extraWritableDirs: [realpathSync.native(extra)],
			});
			expect(warnings).toHaveLength(1);
			expect(warned()).toMatch(
				/invalid probeTimeoutMs in .*\.mxc\.probeTimeoutMs, falling back to 5000/u,
			);
			expect(warned()).not.toMatch(/falling back to defaults/u);
		},
	);

	it.each([
		["zero", 0],
		["negative", -1],
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
		["string", "100"],
		["boolean", true],
		["object", {}],
		["array", []],
	] as const)(
		"rejects invalid nested probeTimeoutMs %s without changing other validated fields",
		(_label, probeTimeoutMs) => {
			expect(
				validateSandboxConfig(
					{ mode: "read-only", probeTimeoutMs: 1000, mxc: { probeTimeoutMs } },
					"test",
				),
			).toEqual({
				mode: "read-only",
				probeTimeoutMs: 5000,
				extraWritableDirs: [],
			});
			expect(warnings).toHaveLength(1);
		},
	);

	it.each([
		["array", [2500]],
		["string", "2500"],
		["number", 2500],
		["boolean", true],
	] as const)(
		"warns and ignores a non-object mxc value (%s), retaining the root timeout and other fields",
		(_label, mxc) => {
			const extra = join(dir, "mxc-invalid-object-extra");
			mkdirSync(extra);
			writeGlobal({
				mode: "read-only",
				probeTimeoutMs: 1000,
				extraWritableDirs: [extra],
				mxc,
			});
			expect(loadSandboxConfig()).toEqual({
				mode: "read-only",
				probeTimeoutMs: 1000,
				extraWritableDirs: [realpathSync.native(extra)],
			});
			expect(warnings).toHaveLength(1);
			expect(warned()).toMatch(/invalid mxc/u);
			expect(warned()).toMatch(/ignoring the mxc object/u);
		},
	);

	it("appends .mxc.probeTimeoutMs to the warning source for nested values", () => {
		const source = "/agent/settings.json#extensionSettings.pi-sandbox";
		validateSandboxConfig({ mxc: { probeTimeoutMs: 0 } }, source);
		expect(warnings).toEqual([
			`sandbox: invalid probeTimeoutMs in ${source}.mxc.probeTimeoutMs, falling back to 5000`,
		]);
	});
});

describe("extraWritableDirs", () => {
	it("canonicalizes and deduplicates existing directories in order", () => {
		const a = join(dir, "extra-a");
		const b = join(dir, "extra-b");
		mkdirSync(a);
		mkdirSync(b);
		writeWritable([a, a, join(a, "."), b]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([realpathSync.native(a), realpathSync.native(b)]);
	});

	it("expands the home directory using isolated platform environment variables", () => {
		const home = join(dir, "home");
		mkdirSync(join(home, "cache"), { recursive: true });
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		writeWritable(["~/cache"]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([realpathSync.native(join(home, "cache"))]);
	});

	it("warns and ignores each invalid entry while retaining valid entries and core fields", () => {
		const file = join(dir, "not-a-dir");
		const ok = join(dir, "extra-ok");
		writeFileSync(file, "x");
		mkdirSync(ok);
		writeGlobal({ mode: "read-only" });
		writeWritable(["relative/cache", "~someone/cache", join(dir, "missing"), file, ok]);
		const cfg = loadSandboxConfig();
		expect(cfg.mode).toBe("read-only");
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(ok)]);
		expect(warned().match(/not an absolute path/gu)).toHaveLength(2);
		expect(warned().match(/not an existing directory/gu)).toHaveLength(2);
	});

	it.each(["nope", 5, null, { dirs: [] }, [1, 2], ["unused", null]])(
		"warns and ignores malformed array value %j without invalidating core fields",
		(value) => {
			writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
			writeWritable(value);
			const cfg = loadSandboxConfig();
			expect(cfg).toMatchObject({ mode: "read-only", probeTimeoutMs: 1234, extraWritableDirs: [] });
			expect(warned()).toMatch(/extraWritableDirs must be an array of path strings/u);
		},
	);

	it("warns but retains a root that covers the isolated agent directory", () => {
		writeWritable([agentDir]);
		const cfg = loadSandboxConfig();
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(agentDir)]);
		expect(warned()).toMatch(/agent dir/u);
	});
});

describe("project presence and workspace cache", () => {
	it("caches project namespace presence by cwd and never validates its values", () => {
		const createSpy = vi.spyOn(SettingsManager, "create");
		try {
			expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
			expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
			expect(createSpy).toHaveBeenCalledTimes(1);
		} finally {
			createSpy.mockRestore();
		}
		writeProject({ probeTimeoutMs: 0 });
		resetSandboxConfigCache();
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(true);
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: false })).toBe(false);
		expect(warnings).toEqual([]);
	});

	it("keys workspace config by cwd, trust, and project-layer capability", () => {
		const other = join(dir, "other-project");
		mkdirSync(other);
		writeGlobal({ mode: "read-only" });
		writeProject({ mode: "workspace-write" });
		writeProject({ mode: "danger-full-access" }, other);
		const unsupported = {
			cwd: projectDir,
			projectTrusted: true,
			projectLayerAllowed: false,
			runnerKind: "unavailable",
		} as const;
		expect(getWorkspaceSandboxConfig(unsupported).mode).toBe("read-only");
		expect(getWorkspaceSandboxConfig(unsupported).mode).toBe("read-only");
		expect(warnings.filter((message) => message.includes("ignored"))).toHaveLength(1);
		expect(getWorkspaceSandboxConfig({ ...unsupported, projectLayerAllowed: true }).mode).toBe("workspace-write");
		expect(getWorkspaceSandboxConfig({ ...unsupported, projectTrusted: false }).mode).toBe("read-only");
		expect(getWorkspaceSandboxConfig({ ...unsupported, cwd: other, projectLayerAllowed: true }).mode).toBe(
			"danger-full-access",
		);
	});
});

describe("buffered config warnings", () => {
	it("does not write to the terminal before a sink is installed", () => {
		setConfigWarningSink(null);
		const rawWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			writeWritable([join(dir, "missing-dir")]);
			expect(loadSandboxConfig().extraWritableDirs).toEqual([]);
			expect(rawWarn).not.toHaveBeenCalled();
			expect(warnings).toEqual([]);
			expect(takeConfigWarnings().join("\n")).toMatch(/not an existing directory/u);
		} finally {
			rawWarn.mockRestore();
		}
	});
});
