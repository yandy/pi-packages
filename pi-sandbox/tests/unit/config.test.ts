import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SANDBOX_CONFIG, getSandboxConfig, getWorkspaceSandboxConfig, hasProjectSandboxConfig, loadSandboxConfig, loadSandboxConfigParts, resetSandboxConfigCache, validateSandboxConfig } from "../../src/config";
import { resetConfigWarningStateForTests, setConfigWarningSink, takeConfigWarnings } from "../../src/config-warnings";

let dir: string;
let agentDir: string;
let projectDir: string;
/** 每个测试的 global `extensionSettings.pi-sandbox` 内存快照；writeWritable 只改其中一个字段。 */
let sandboxSettings: Record<string, unknown> = {};

/**
 * 配置告警不再直写 console.warn，而是先入缓冲、由 index.ts 在 session_start 安装出口后补发
 * （spec 2026-11-18）。这里装一个收集出口：既验证「告警发没发」，也验证「发到哪」——
 * 加载期产生的告警只会落到这个数组，不会漏到终端。
 */
let warnings: string[] = [];

function warned(): string {
	return warnings.join(" ");
}

function settingsPath(): string {
	return join(agentDir, "settings.json");
}

function writeSettingsRoot(root: unknown) {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(settingsPath(), typeof root === "string" ? root : JSON.stringify(root));
}

function writeGlobal(obj: Record<string, unknown>) {
	sandboxSettings = { ...obj };
	writeSettingsRoot({ extensionSettings: { "pi-sandbox": sandboxSettings } });
}

/** 绕过对象包装，直接写原始 settings.json 文本（整文件 JSON 语法/根类型测试用）。 */
function writeRawSettings(content: string) {
	writeSettingsRoot(content);
}

function writeProject(obj: Record<string, unknown>, cwd = projectDir) {
	mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(
		join(cwd, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({ extensionSettings: { "pi-sandbox": obj } }),
	);
}

function writeWritable(content: unknown) {
	sandboxSettings.extraWritableDirs = content;
	writeSettingsRoot({ extensionSettings: { "pi-sandbox": sandboxSettings } });
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cfg-"));
	agentDir = join(dir, "agent");
	projectDir = join(dir, "project");
	mkdirSync(projectDir, { recursive: true });
	sandboxSettings = {};
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	resetConfigWarningStateForTests();
	// 配置按模块实例缓存：不清掉的话每条用例都会命中上一条的缓存，读不到自己写的文件
	resetSandboxConfigCache();
	warnings = [];
	setConfigWarningSink((message) => warnings.push(message));
});
afterEach(() => {
	resetConfigWarningStateForTests();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("loadSandboxConfig", () => {
	it("falls back to defaults when no files exist", () => {
		expect(loadSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
	});
	it("reads every global field from extensionSettings.pi-sandbox", () => {
		writeGlobal({
			mode: "read-only",
			runnerCommand: ["myrunner"],
			runnerFailureSignatures: ["myrunner: "],
			probeTimeoutMs: 1000,
			toolStorage: false,
		});
		const cfg = loadSandboxConfig();
		expect(cfg).toMatchObject({
			mode: "read-only",
			runnerCommand: ["myrunner"],
			runnerFailureSignatures: ["myrunner: "],
			probeTimeoutMs: 1000,
			toolStorage: false,
		});
	});
	it("project settings are ignored even with an explicit cwd: no field merges, no warning", () => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1000 });
		// 项目文件刻意写最宽松/最危险的组合：一个字段都不得参与解析，也不得告警。
		writeProject({
			mode: "danger-full-access",
			runnerCommand: ["r"],
			runnerFailureSignatures: ["r:"],
			probeTimeoutMs: 0,
			toolStorage: false,
			extraWritableDirs: [projectDir],
		});
		const cfg = loadSandboxConfig({ cwd: projectDir });
		expect(cfg.mode).toBe("read-only"); // 项目 mode 不生效，全局值胜出
		expect(cfg.probeTimeoutMs).toBe(1000); // 全局字段不被项目覆盖
		expect(cfg.runnerCommand).toBeNull(); // 项目 runnerCommand 完全不进入解析
		expect(cfg.toolStorage).toBe(true);
		expect(cfg.extraWritableDirs).toEqual([]); // 项目可写根同样不读
		expect(warnings).toEqual([]);
	});
	it("creates the settings manager for the explicit project cwd with project loading disabled", () => {
		const createSpy = vi.spyOn(SettingsManager, "create");
		try {
			loadSandboxConfig({ cwd: projectDir });
			expect(createSpy).toHaveBeenCalledExactlyOnceWith(projectDir, agentDir, { projectTrusted: false });
		} finally {
			createSpy.mockRestore();
		}
	});
	it("a project settings file alone (no global settings) leaves defaults in place", () => {
		writeProject({ mode: "danger-full-access", probeTimeoutMs: 1000, runnerCommand: ["r"] });
		expect(loadSandboxConfig({ cwd: projectDir })).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warnings).toEqual([]);
	});
	it("invalid global mode warns with the settings path and namespace, then falls back to default", () => {
		writeGlobal({ mode: "yolo" });
		expect(loadSandboxConfig().mode).toBe("workspace-write");
		const text = warned();
		expect(text).toMatch(/invalid mode/u);
		expect(text).toContain(settingsPath());
		expect(text).toContain("extensionSettings.pi-sandbox");
	});
	it("legacy image/runtime/host keys in the namespace are ignored silently", () => {
		writeGlobal({ image: { name: "x" }, runtime: { engine: "docker" }, host: { commands: [] }, mode: "read-only" });
		expect(loadSandboxConfig().mode).toBe("read-only");
		expect(warnings).toEqual([]);
	});
	it("corrupt settings.json is owned by the host: extension receives defaults without a second parse or throw", () => {
		writeRawSettings("{broken");
		expect(loadSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warnings).toEqual([]);
	});
	it("non-object settings roots (array/number/string/boolean/null) yield defaults without throwing", () => {
		for (const content of ["5", "[1,2]", '"workspace-write"', "true", "null"]) {
			writeRawSettings(content);
			expect(loadSandboxConfig(), content).toEqual(DEFAULT_SANDBOX_CONFIG); // 不抛
		}
	});
	it("a non-object pi-sandbox namespace yields defaults", () => {
		for (const namespace of ["5", "[1,2]", '"read-only"', "true", "null"]) {
			writeSettingsRoot(`{"extensionSettings":{"pi-sandbox":${namespace}}}`);
			expect(loadSandboxConfig(), namespace).toEqual(DEFAULT_SANDBOX_CONFIG);
		}
	});
	it("legacy sandbox.json and sandbox-writable.json are ignored without compatibility warnings", () => {
		const extra = join(dir, "old-extra");
		mkdirSync(extra);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "sandbox.json"), JSON.stringify({ mode: "danger-full-access", probeTimeoutMs: 1 }));
		writeFileSync(join(agentDir, "sandbox-writable.json"), JSON.stringify([extra]));
		expect(loadSandboxConfig({ cwd: projectDir })).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warnings).toEqual([]);
	});
});

describe("toolStorage", () => {
	it("enables built-in tool storage by default", () => {
		expect(loadSandboxConfig().toolStorage).toBe(true);
	});
	it.each([true, false])("preserves explicit %s", (enabled) => {
		writeGlobal({ toolStorage: enabled });
		expect(loadSandboxConfig().toolStorage).toBe(enabled);
	});
	it("warns and falls back to enabled for a non-boolean value", () => {
		writeGlobal({ toolStorage: "false" });
		expect(loadSandboxConfig().toolStorage).toBe(true);
		expect(warned()).toMatch(/invalid toolStorage/u);
	});
	it("ignores the project-level field silently", () => {
		writeProject({ toolStorage: false });
		expect(loadSandboxConfig({ cwd: projectDir }).toolStorage).toBe(true);
		expect(warnings).toEqual([]);
	});
	it("keeps the field independent from a malformed extraWritableDirs value", () => {
		writeGlobal({ toolStorage: false });
		writeWritable("{broken");
		expect(loadSandboxConfig().toolStorage).toBe(false);
		expect(warned()).toMatch(/extraWritableDirs must be an array of path strings/u);
	});
});

describe("windows-acl 下的 toolStorage 告警", () => {
	it("win32: an explicit toolStorage: true warns once that it is ignored", () => {
		writeGlobal({ toolStorage: true });
		getSandboxConfig({ platform: "win32" });
		getSandboxConfig({ platform: "win32" });
		expect(warnings).toEqual(["sandbox: toolStorage is ignored on Windows — granting shared tool storage would spread Low integrity labels to executables outside the sandbox. Commands that need to write tool storage fail confined and go through escalation."]);
	});
	it.each([
		["the default", {}],
		["an explicit false", { toolStorage: false }],
		["a custom runner", { toolStorage: true, runnerCommand: ["r"], runnerFailureSignatures: ["r: "] }],
	])("win32: no warning for %s", (_label, raw) => {
		writeGlobal(raw);
		getSandboxConfig({ platform: "win32" });
		expect(warnings.filter((w) => w.startsWith("sandbox: toolStorage is ignored"))).toEqual([]);
	});
	it("other platforms never warn about toolStorage", () => {
		writeGlobal({ toolStorage: true });
		getSandboxConfig({ platform: "linux" });
		expect(warnings).toEqual([]);
	});
});

describe("getSandboxConfig (fail-safe + cache)", () => {
	afterEach(() => { resetSandboxConfigCache(); });
	it("pairing-violation global config falls back to DEFAULT with a warn, never throws (I2)", () => {
		writeGlobal({ runnerCommand: ["myrunner"] }); // 缺 runnerFailureSignatures → validate throw
		expect(getSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warned()).toMatch(/falling back to defaults/u);
	});
	it.each([
		["runner pair violation", { runnerCommand: ["myrunner"] }],
		["invalid probeTimeoutMs", { probeTimeoutMs: 0 }],
	])("core validation failure (%s) keeps valid extraWritableDirs from the same namespace", (_label, invalidCore) => {
		const extra = join(dir, "isolated-extra");
		mkdirSync(extra);
		writeGlobal(invalidCore);
		writeWritable([extra]);
		resetSandboxConfigCache();
		const cfg = getSandboxConfig();
		expect(cfg.mode).toBe(DEFAULT_SANDBOX_CONFIG.mode);
		expect(cfg.probeTimeoutMs).toBe(DEFAULT_SANDBOX_CONFIG.probeTimeoutMs);
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(extra)]);
		expect(warned()).toMatch(/falling back to defaults/u);
		expect(warned()).toMatch(/valid extra writable roots from the same namespace were kept/u);
	});
	it("caches: second call does not re-warn", () => {
		writeGlobal({ probeTimeoutMs: 0 }); // 非法 → throw → fail-safe
		expect(getSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(getSandboxConfig()).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warnings).toHaveLength(1);
	});
	it("a project settings file never enters the fail-safe path", () => {
		writeProject({ runnerCommand: ["myrunner"] }); // 若误读 project 层会 throw → fail-safe warn
		expect(getSandboxConfig({ cwd: projectDir })).toEqual(DEFAULT_SANDBOX_CONFIG);
		expect(warnings).toEqual([]);
	});
});

describe("trusted project settings layer", () => {
	it("merges every field over global when the backend accepts project config", () => {
		const projectExtra = join(dir, "project-extra");
		mkdirSync(projectExtra);
		writeGlobal({
			mode: "read-only",
			probeTimeoutMs: 1000,
			toolStorage: false,
			runnerCommand: ["global-runner"],
			runnerFailureSignatures: ["global: "],
		});
		writeProject({
			mode: "workspace-write",
			probeTimeoutMs: 2000,
			toolStorage: true,
			runnerCommand: ["project-runner"],
			runnerFailureSignatures: ["project: "],
			extraWritableDirs: [projectExtra],
		});

		const cfg = loadSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true });

		expect(cfg).toMatchObject({
			mode: "workspace-write",
			probeTimeoutMs: 2000,
			toolStorage: true,
			runnerCommand: ["project-runner"],
			runnerFailureSignatures: ["project: "],
			extraWritableDirs: [realpathSync.native(projectExtra)],
		});
		expect(warnings).toEqual([]);
	});

	it("replaces global arrays instead of concatenating them", () => {
		const globalExtra = join(dir, "global-extra");
		const projectExtra = join(dir, "project-extra");
		mkdirSync(globalExtra);
		mkdirSync(projectExtra);
		writeGlobal({ extraWritableDirs: [globalExtra] });
		writeProject({ extraWritableDirs: [projectExtra] });

		const cfg = loadSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true });

		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(projectExtra)]);
	});

	it("ignores and does not validate project fields when the selected runner is unsupported", () => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
		writeProject({ mode: "danger-full-access", probeTimeoutMs: 0, runnerCommand: ["unpaired"] });

		const cfg = loadSandboxConfig({
			cwd: projectDir,
			projectTrusted: true,
			projectLayerAllowed: false,
			runnerKind: "landlock",
		});

		expect(cfg.mode).toBe("read-only");
		expect(cfg.probeTimeoutMs).toBe(1234);
		expect(cfg.runnerCommand).toBeNull();
		expect(warned()).toMatch(/project extensionSettings\.pi-sandbox/u);
		expect(warned()).toMatch(/ignored/u);
		expect(warned()).toMatch(/landlock/u);
		expect(warned()).not.toMatch(/probeTimeoutMs must be positive/u);
		expect(warned()).not.toMatch(/must be configured together/u);
	});

	it("does not read the project layer when trust is false, even if the backend allows it", () => {
		writeGlobal({ mode: "read-only" });
		writeProject({ mode: "danger-full-access", probeTimeoutMs: 0 });

		const cfg = loadSandboxConfig({ cwd: projectDir, projectTrusted: false, projectLayerAllowed: true });

		expect(cfg.mode).toBe("read-only");
		expect(warnings).toEqual([]);
	});

	it("caches the project namespace presence result per cwd until reset", () => {
		const createSpy = vi.spyOn(SettingsManager, "create");
		try {
			expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
			expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
			expect(createSpy).toHaveBeenCalledTimes(1);
		} finally {
			createSpy.mockRestore();
		}
	});

	it("reports whether a non-empty explicit project namespace exists without validating it", () => {
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
		writeProject({});
		resetSandboxConfigCache(); // file changes require a fresh config generation
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(false);
		writeProject({ mode: "read-only" });
		resetSandboxConfigCache();
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(true);
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: false })).toBe(false);

		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": "not-an-object" } }),
		);
		resetSandboxConfigCache();
		expect(hasProjectSandboxConfig({ cwd: projectDir, projectTrusted: true })).toBe(true);
	});

	it("caches workspace configs by cwd, trust, and capability and warns once for an ignored layer", () => {
		writeGlobal({ mode: "read-only" });
		writeProject({ mode: "workspace-write" });
		const unsupported = {
			cwd: projectDir,
			projectTrusted: true,
			projectLayerAllowed: false,
			runnerKind: "landlock",
		} as const;

		expect(getWorkspaceSandboxConfig(unsupported).mode).toBe("read-only");
		expect(getWorkspaceSandboxConfig(unsupported).mode).toBe("read-only");
		expect(warnings.filter((message) => message.includes("ignored"))).toHaveLength(1);
		expect(getWorkspaceSandboxConfig({ ...unsupported, projectLayerAllowed: true }).mode).toBe("workspace-write");
		expect(getWorkspaceSandboxConfig({ ...unsupported, projectTrusted: false }).mode).toBe("read-only");
	});

	it("keeps separate cwds separate", () => {
		const other = join(dir, "other-project");
		mkdirSync(other);
		writeProject({ mode: "workspace-write" }, projectDir);
		writeProject({ mode: "read-only" }, other);

		expect(getWorkspaceSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true }).mode)
			.toBe("workspace-write");
		expect(getWorkspaceSandboxConfig({ cwd: other, projectTrusted: true, projectLayerAllowed: true }).mode)
			.toBe("read-only");
	});

	it("keeps valid project extra roots when project core validation fails", () => {
		const extra = join(dir, "project-fail-safe-extra");
		mkdirSync(extra);
		writeProject({ probeTimeoutMs: 0, extraWritableDirs: [extra] });

		const cfg = getWorkspaceSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true });

		expect(cfg.probeTimeoutMs).toBe(DEFAULT_SANDBOX_CONFIG.probeTimeoutMs);
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(extra)]);
		expect(warned()).toMatch(/falling back to defaults/u);
	});

	it("names the project settings file in layered validation warnings", () => {
		writeProject({ mode: "not-a-mode" });

		loadSandboxConfig({ cwd: projectDir, projectTrusted: true, projectLayerAllowed: true });

		expect(warned()).toContain(join(projectDir, CONFIG_DIR_NAME, "settings.json"));
	});
});

describe("loadSandboxConfigParts", () => {
	it("returns the validated core and writable roots on success", () => {
		const extra = join(dir, "parts-success");
		mkdirSync(extra);
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
		writeWritable([extra]);

		const parts = loadSandboxConfigParts();

		expect(parts.ok).toBe(true);
		if (!parts.ok) return;
		expect(parts.core.mode).toBe("read-only");
		expect(parts.core.probeTimeoutMs).toBe(1234);
		expect(parts.extraWritableDirs).toEqual([realpathSync.native(extra)]);
	});

	it("keeps writable roots separate from a core validation error", () => {
		const extra = join(dir, "parts-extra");
		mkdirSync(extra);
		writeGlobal({ probeTimeoutMs: 0 });
		writeWritable([extra]);

		const parts = loadSandboxConfigParts();

		expect(parts.ok).toBe(false);
		if (parts.ok) return;
		expect(parts.error).toBeInstanceOf(Error);
		expect(parts.error).toMatchObject({ message: expect.stringMatching(/probeTimeoutMs must be a positive finite number/u) });
		expect(parts.extraWritableDirs).toEqual([realpathSync.native(extra)]);
	});
});

describe("validateSandboxConfig", () => {
	it("runnerCommand requires runnerFailureSignatures and vice versa", () => {
		expect(() => validateSandboxConfig({ runnerCommand: ["myrunner"] }, "test")).toThrow(/runnerFailureSignatures/);
		expect(() => validateSandboxConfig({ runnerFailureSignatures: ["x:"] }, "test")).toThrow(/runnerCommand/);
	});
	it("signatures must be non-empty single-line strings", () => {
		expect(() => validateSandboxConfig({ runnerCommand: ["r"], runnerFailureSignatures: [""] }, "t")).toThrow();
		expect(() => validateSandboxConfig({ runnerCommand: ["r"], runnerFailureSignatures: ["a\nb"] }, "t")).toThrow();
	});
	it("valid pair passes through", () => {
		const cfg = validateSandboxConfig({ runnerCommand: ["r"], runnerFailureSignatures: ["r:"] }, "t");
		expect(cfg.runnerCommand).toEqual(["r"]);
	});
	it("probeTimeoutMs must be a positive finite number (0 means unbounded to Node)", () => {
		expect(() => validateSandboxConfig({ probeTimeoutMs: 0 }, "t")).toThrow(/probeTimeoutMs/);
		expect(() => validateSandboxConfig({ probeTimeoutMs: Number.NaN }, "t")).toThrow(/probeTimeoutMs/);
		expect(validateSandboxConfig({ probeTimeoutMs: 100 }, "t").probeTimeoutMs).toBe(100);
	});
	it("does not resolve extraWritableDirs itself; loadWritableDirs merges them later", () => {
		const cfg = validateSandboxConfig({ extraWritableDirs: "nope" }, "t");
		expect(cfg.extraWritableDirs).toEqual([]);
	});
});

describe("extraWritableDirs（extensionSettings.pi-sandbox）", () => {
	it("缺省/空数组时为空且不告警", () => {
		expect(loadSandboxConfig().extraWritableDirs).toEqual([]);
		expect(DEFAULT_SANDBOX_CONFIG.extraWritableDirs).toEqual([]);
		expect(warnings).toEqual([]);
	});
	it("解析已存在目录，按 canonical 拼写去重并保持顺序", () => {
		const a = join(dir, "extra-a");
		const b = join(dir, "extra-b");
		mkdirSync(a);
		mkdirSync(b);
		writeWritable([a, a, join(a, "."), b]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([realpathSync.native(a), realpathSync.native(b)]);
	});
	it("展开 ~/ 到用户主目录", () => {
		const home = join(dir, "home");
		mkdirSync(join(home, "cache"), { recursive: true });
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		writeWritable(["~/cache"]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([realpathSync.native(join(home, "cache"))]);
	});
	it("非绝对、~user、缺失、文件条目都告警并丢弃，其余条目照常", () => {
		const file = join(dir, "not-a-dir");
		writeFileSync(file, "x");
		const ok = join(dir, "extra-ok");
		mkdirSync(ok);
		writeWritable(["relative/cache", "~someone/cache", join(dir, "missing"), file, ok]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([realpathSync.native(ok)]);
		const text = warned();
		expect(text).toMatch(/extensionSettings\.pi-sandbox\.extraWritableDirs/u);
		// 逐条语义各有自己的告警：relative/cache 与 ~someone/cache 不是绝对路径，
		// missing 与 not-a-dir 不是已存在目录。
		expect(text.match(/not an absolute path/gu)).toHaveLength(2);
		expect(text.match(/not an existing directory/gu)).toHaveLength(2);
	});
	it("不是字符串数组：告警 + 空列表，且不连坐核心字段", () => {
		writeGlobal({ mode: "read-only", probeTimeoutMs: 1234 });
		const cases = [
			{ content: "{broken", expected: /extraWritableDirs must be an array of path strings/u },
			{ content: "nope", expected: /extraWritableDirs must be an array of path strings/u },
			{ content: "/abs/path", expected: /extraWritableDirs must be an array of path strings/u },
			{ content: 5, expected: /extraWritableDirs must be an array of path strings/u },
			{ content: null, expected: /extraWritableDirs must be an array of path strings/u },
			{ content: { dirs: ["/tmp"] }, expected: /extraWritableDirs must be an array of path strings/u },
			{ content: [1, 2], expected: /extraWritableDirs must be an array of path strings/u },
			{ content: ["/tmp", null], expected: /extraWritableDirs must be an array of path strings/u },
		] as const;
		for (const { content, expected } of cases) {
			// 逐轮清告警：否则解析分支的告警会喂饱循环外的断言，另两个分支就没被钉住。
			warnings = [];
			writeWritable(content);
			resetSandboxConfigCache();
			const label = String(content);
			const cfg = loadSandboxConfig(); // 不抛
			expect(cfg.extraWritableDirs, label).toEqual([]);
			expect(cfg.mode, label).toBe("read-only");
			expect(cfg.probeTimeoutMs, label).toBe(1234);
			expect(warned(), label).toMatch(expected);
			expect(warned(), label).toContain(settingsPath());
		}
	});
	it("只写 extraWritableDirs 时其余字段仍是默认", () => {
		const extra = join(dir, "only-writable");
		mkdirSync(extra);
		writeWritable([extra]);
		const cfg = loadSandboxConfig();
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(extra)]);
		expect(cfg.mode).toBe(DEFAULT_SANDBOX_CONFIG.mode);
		expect(cfg.probeTimeoutMs).toBe(DEFAULT_SANDBOX_CONFIG.probeTimeoutMs);
		expect(cfg.runnerCommand).toBeNull();
	});
	it("空数组等价于缺省：空列表且不告警", () => {
		writeWritable([]);
		expect(loadSandboxConfig().extraWritableDirs).toEqual([]);
		expect(warnings).toEqual([]);
	});
	it("项目 settings 里的 extraWritableDirs 静默忽略，即使全局没有该字段", () => {
		const projectExtra = join(dir, "project-extra");
		mkdirSync(projectExtra);
		writeProject({ extraWritableDirs: [projectExtra] });
		// 被测代码唯一可能读到项目层的另一条路径是 process.cwd()：把 cwd 真的放到项目目录，
		// 同时显式注入 cwd，否则夹具与 cwd 永不相交，这条断言会变成装饰性的（变异不敏感）。
		const prev = process.cwd();
		try {
			process.chdir(projectDir);
			expect(loadSandboxConfig({ cwd: projectDir }).extraWritableDirs).toEqual([]);
			expect(warnings).toEqual([]);
		} finally {
			process.chdir(prev);
		}
	});
	it("条目等于 pi 的 agent 目录：告警但仍保留该条（warn-only，不丢弃）", () => {
		writeWritable([agentDir]);
		const cfg = loadSandboxConfig();
		expect(cfg.extraWritableDirs).toEqual([realpathSync.native(agentDir)]);
		expect(warned()).toMatch(/agent dir/u);
	});
});

describe("配置告警的落点（spec 2026-11-18）", () => {
	it("没有安装出口（factory 顶部加载配置那一刻）时不往终端写字，告警留在缓冲里", () => {
		setConfigWarningSink(null); // 回到「还没有 ctx」的状态
		const rawWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			writeWritable([join(dir, "missing-dir")]);
			expect(loadSandboxConfig().extraWritableDirs).toEqual([]);
			expect(rawWarn).not.toHaveBeenCalled();
			expect(warnings).toEqual([]); // 收集出口已摘除，告警不进它
			// 告警在缓冲里等人接管（index.ts 会在 session_start 安装出口补发）
			expect(takeConfigWarnings().join(" ")).toMatch(/not an existing directory/u);
		} finally {
			rawWarn.mockRestore();
		}
	});
});
