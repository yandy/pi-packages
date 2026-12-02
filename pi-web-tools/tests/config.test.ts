import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 与实现同构：实现用 join(agentDir, "web-tools.json") 与 join(cwd, CONFIG_DIR_NAME, "web-tools.json")
// 构造路径（src/config.ts），mock 期望值必须走同一组合，Windows 上才会命中。
const GLOBAL_CONFIG_PATH = resolve("/home/user/.myapp/agent", "web-tools.json");
const PROJECT_CONFIG_PATH = resolve("/project", ".myapp", "web-tools.json");

const mockReadFileSync = vi.fn();
const mockExistsSync = vi.fn();
vi.mock("node:fs", () => ({
	existsSync: mockExistsSync,
	readFileSync: mockReadFileSync,
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	CONFIG_DIR_NAME: ".myapp",
	getAgentDir: () => "/home/user/.myapp/agent",
}));

let loadConfig: typeof import("../src/config.js").loadConfig;

beforeEach(() => {
	vi.resetModules();
	mockReadFileSync.mockReset();
	mockExistsSync.mockReset();
});

/**
 * 两层配置文件的真实形状：只有提供内容的那一层才算存在；
 * `existsSync` 与 `readFileSync` 共用同一张表，避免测试里出现“文件存在但内容缺失”。
 */
function setConfigFiles(files: { global?: unknown; project?: unknown }): void {
	const entries: Array<[string, string]> = [];
	if (files.global !== undefined) entries.push([GLOBAL_CONFIG_PATH, JSON.stringify(files.global)]);
	if (files.project !== undefined) entries.push([PROJECT_CONFIG_PATH, JSON.stringify(files.project)]);
	const lookup = (path: string): string | undefined => entries.find(([key]) => key === path)?.[1];
	mockExistsSync.mockImplementation((path: string) => lookup(path) !== undefined);
	mockReadFileSync.mockImplementation((path: string) => {
		const content = lookup(path);
		if (content === undefined) throw new Error("ENOENT");
		return content;
	});
}

async function importModule() {
	const mod = await import("../src/config.js");
	loadConfig = mod.loadConfig;
	return mod;
}

describe("loadConfig", () => {
	it("loads global config from AgentDir/web-tools.json", async () => {
		setConfigFiles({ global: { websearch: { provider: "deepseek" } } });

		await importModule();
		const config = loadConfig("/project");

		expect(config.websearch?.provider).toBe("deepseek");
	});

	it("loads project config from cwd/CONFIG_DIR_NAME/web-tools.json", async () => {
		setConfigFiles({ project: { webfetch: { provider: "deepseek" } } });

		await importModule();
		const config = loadConfig("/project");

		expect(config.webfetch?.provider).toBe("deepseek");
	});

	it("project config overrides global config at section level", async () => {
		setConfigFiles({
			global: { websearch: { provider: "exa" }, webfetch: { provider: "deepseek" } },
			project: { websearch: { provider: "aliyun" } },
		});

		await importModule();
		const config = loadConfig("/project");

		expect(config.websearch?.provider).toBe("aliyun");
		expect(config.webfetch?.provider).toBe("deepseek");
	});

	it("merges independent sections from global and project", async () => {
		setConfigFiles({
			global: { websearch: { provider: "deepseek" } },
			project: { webfetch: { provider: "deepseek" } },
		});

		await importModule();
		const config = loadConfig("/project");

		expect(config.websearch?.provider).toBe("deepseek");
		expect(config.webfetch?.provider).toBe("deepseek");
	});

	it("returns empty config when neither global nor project config exists", async () => {
		setConfigFiles({});

		await importModule();
		const config = loadConfig("/project");

		expect(config).toEqual({});
	});

	it("caches config per cwd", async () => {
		setConfigFiles({ global: { websearch: { provider: "exa" } } });

		await importModule();
		loadConfig("/project");
		const readsAfterFirst = mockReadFileSync.mock.calls.length;
		loadConfig("/project");

		expect(mockReadFileSync.mock.calls.length).toBe(readsAfterFirst);
	});
});

// ---------------------------------------------------------------------------
// resolveProvider
// ---------------------------------------------------------------------------

describe("resolveProvider", () => {
	beforeEach(async () => {
		await importModule();
	});

	it("param value overrides config", async () => {
		const { resolveProvider } = await import("../src/config.js");
		const result = resolveProvider("websearch", "exa", { websearch: { provider: "deepseek" } });
		expect(result).toEqual({ provider: "exa" });
	});

	it("uses valid config value when param absent", async () => {
		const { resolveProvider } = await import("../src/config.js");
		const result = resolveProvider("webfetch", undefined, { webfetch: { provider: "deepseek" } });
		expect(result).toEqual({ provider: "deepseek" });
	});

	it("returns error for invalid websearch config value", async () => {
		const { resolveProvider } = await import("../src/config.js");
		const result = resolveProvider("websearch", undefined, { websearch: { provider: "exaa" } });
		expect(result).toEqual({
			error: 'Invalid provider "exaa" for websearch in web-tools.json. Expected one of: exa, deepseek, aliyun',
		});
	});

	it("returns error for invalid webfetch config value", async () => {
		const { resolveProvider } = await import("../src/config.js");
		const result = resolveProvider("webfetch", undefined, { webfetch: { provider: "remote" } });
		expect(result).toEqual({
			error: 'Invalid provider "remote" for webfetch in web-tools.json. Expected one of: local, deepseek',
		});
	});

	it("returns empty when neither param nor config present", async () => {
		const { resolveProvider } = await import("../src/config.js");
		const result = resolveProvider("websearch", undefined, {});
		expect(result).toEqual({});
	});
});
