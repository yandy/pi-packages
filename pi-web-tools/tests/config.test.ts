import { beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../index.js";
import { loadConfig, resolveProvider } from "../src/config.js";

const network = vi.hoisted(() => ({
	search: vi.fn(),
	webFetch: vi.fn(),
}));

// The wiring tests below deliberately reach provider resolution and then stop on
// an invalid configured provider. Mocking the network boundary keeps them offline
// even if provider resolution is accidentally bypassed.
vi.mock("../src/web_search/index.js", () => ({
	buildProviders: () => [],
	search: network.search,
}));

vi.mock("../src/web_fetch.js", () => ({
	webFetch: network.webFetch,
}));

beforeEach(() => {
	network.search.mockClear();
	network.webFetch.mockClear();
});

function webToolsSettings(namespace: unknown): unknown {
	return { extensionSettings: { "pi-web-tools": namespace } };
}

describe("loadConfig", () => {
	it("returns an empty config when the namespace is absent", () => {
		expect(loadConfig(undefined)).toEqual({});
		expect(loadConfig({})).toEqual({});
		expect(loadConfig({ extensionSettings: {} })).toEqual({});
		expect(loadConfig({ extensionSettings: null })).toEqual({});
	});

	it("ignores provider fields from other extension namespaces", () => {
		expect(
			loadConfig({
				extensionSettings: {
					"pi-coding-tools": { websearch: { provider: "exa" } },
				},
			}),
		).toEqual({});
	});

	it("reads both tool sections from the pi-web-tools namespace", () => {
		const config = loadConfig(
			webToolsSettings({
				websearch: { provider: "deepseek" },
				webfetch: { provider: "local" },
			}),
		);

		expect(config).toEqual({
			websearch: { provider: "deepseek" },
			webfetch: { provider: "local" },
		});
	});

	it.each([[null], ["pi-web-tools"], [42], [true], [[]]])("ignores a non-object namespace (%j)", (namespace) => {
		expect(loadConfig(webToolsSettings(namespace))).toEqual({});
	});

	it.each([[null], ["deepseek"], [42], [true], [[]]])("ignores a non-object websearch section (%j)", (section) => {
		const config = loadConfig(webToolsSettings({ websearch: section }));
		expect(config.websearch?.provider).toBeUndefined();
	});

	it.each([[null], ["deepseek"], [42], [true], [[]]])("ignores a non-object webfetch section (%j)", (section) => {
		const config = loadConfig(webToolsSettings({ webfetch: section }));
		expect(config.webfetch?.provider).toBeUndefined();
	});

	it("omits non-string providers and unknown fields", () => {
		const config = loadConfig(
			webToolsSettings({
				websearch: { provider: 42, unknown: "ignored" },
				webfetch: { provider: null },
				otherTool: { provider: "exa" },
			}),
		);

		expect(config).toEqual({});
	});

	it("returns only the two recognized tool sections", () => {
		const config = loadConfig(
			webToolsSettings({
				websearch: { provider: "exa" },
				unknownSection: { provider: "deepseek" },
			}),
		);

		expect(config).toEqual({ websearch: { provider: "exa" } });
		expect(config).not.toHaveProperty("unknownSection");
	});

	it("retains an invalid string provider for resolveProvider to reject later", () => {
		const config = loadConfig(webToolsSettings({ websearch: { provider: "exaa" } }));
		expect(config.websearch?.provider).toBe("exaa");

		expect(resolveProvider("websearch", undefined, config)).toEqual({
			error: 'Invalid provider "exaa" for websearch in extensionSettings.pi-web-tools.websearch.provider. Expected one of: exa, deepseek, aliyun',
		});
	});

	it("does not cache snapshots between calls", () => {
		const first = loadConfig(webToolsSettings({ websearch: { provider: "exa" } }));
		const second = loadConfig(webToolsSettings({ websearch: { provider: "aliyun" } }));
		const third = loadConfig(webToolsSettings({ websearch: { provider: "deepseek" } }));

		expect(first.websearch?.provider).toBe("exa");
		expect(second.websearch?.provider).toBe("aliyun");
		expect(third.websearch?.provider).toBe("deepseek");
	});
});

// ---------------------------------------------------------------------------
// resolveProvider
// ---------------------------------------------------------------------------

describe("resolveProvider", () => {
	it("param value overrides config", () => {
		const result = resolveProvider("websearch", "exa", { websearch: { provider: "deepseek" } });
		expect(result).toEqual({ provider: "exa" });
	});

	it("uses valid config value when param absent", () => {
		const result = resolveProvider("webfetch", undefined, { webfetch: { provider: "deepseek" } });
		expect(result).toEqual({ provider: "deepseek" });
	});

	it("returns error for invalid websearch config value", () => {
		const result = resolveProvider("websearch", undefined, { websearch: { provider: "exaa" } });
		expect(result).toEqual({
			error: 'Invalid provider "exaa" for websearch in extensionSettings.pi-web-tools.websearch.provider. Expected one of: exa, deepseek, aliyun',
		});
	});

	it("returns error for invalid webfetch config value", () => {
		const result = resolveProvider("webfetch", undefined, { webfetch: { provider: "remote" } });
		expect(result).toEqual({
			error: 'Invalid provider "remote" for webfetch in extensionSettings.pi-web-tools.webfetch.provider. Expected one of: local, deepseek',
		});
	});

	it("returns empty when neither param nor config present", () => {
		const result = resolveProvider("websearch", undefined, {});
		expect(result).toEqual({});
	});
});

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

interface ExecuteResult {
	content: Array<{ type: string; text: string }>;
	isError?: boolean;
}

interface RegisteredTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<ExecuteResult>;
}

function captureTools(getSettings: () => unknown): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
		getSettings,
	};
	extension(pi as never);
	return tools;
}

function executeContext(): unknown {
	return {
		modelRegistry: {
			getApiKeyForProvider: vi.fn().mockResolvedValue(undefined),
		},
	};
}

describe("extension settings wiring", () => {
	it("does not read settings during extension factory execution", () => {
		const getSettings = vi.fn(() => ({}));
		captureTools(getSettings);
		expect(getSettings).not.toHaveBeenCalled();
	});

	it("websearch reads pi.getSettings() during execute and reports the settings path", async () => {
		const tool = captureTools(() => webToolsSettings({ websearch: { provider: "exaa" } })).get("websearch");
		expect(tool).toBeDefined();

		const result = await tool?.execute("call-1", { query: "query" }, undefined, undefined, executeContext());

		expect(result?.isError).toBe(true);
		expect(result?.content[0]?.text).toBe(
			'Search failed: Invalid provider "exaa" for websearch in extensionSettings.pi-web-tools.websearch.provider. Expected one of: exa, deepseek, aliyun',
		);
		expect(network.search).not.toHaveBeenCalled();
	});

	it("webfetch reads pi.getSettings() during execute and reports the settings path", async () => {
		const tool = captureTools(() => webToolsSettings({ webfetch: { provider: "remote" } })).get("webfetch");
		expect(tool).toBeDefined();

		const result = await tool?.execute(
			"call-2",
			{ url: "https://example.com" },
			undefined,
			undefined,
			executeContext(),
		);

		expect(result?.isError).toBe(true);
		expect(result?.content[0]?.text).toBe(
			'Fetch failed: Invalid provider "remote" for webfetch in extensionSettings.pi-web-tools.webfetch.provider. Expected one of: local, deepseek',
		);
		expect(network.webFetch).not.toHaveBeenCalled();
	});

	it("resolves a fresh settings snapshot for every execution", async () => {
		let provider = "exaa";
		const tool = captureTools(() => webToolsSettings({ websearch: { provider } })).get("websearch");
		const context = executeContext();

		const first = await tool?.execute("call-3", { query: "query" }, undefined, undefined, context);
		provider = "exbb";
		const second = await tool?.execute("call-4", { query: "query" }, undefined, undefined, context);

		expect(first?.content[0]?.text).toContain('Invalid provider "exaa"');
		expect(second?.content[0]?.text).toContain('Invalid provider "exbb"');
	});
});
