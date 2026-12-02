import { afterEach, describe, expect, it, vi } from "vitest";

const baseTrue = {
	ast_grep_search: true,
	ast_grep_replace: true,
	lsp_symbols: true,
	lsp_hover: true,
	lsp_navigate: true,
};

const GLOBAL_SUFFIX = "agent/coding-tools.json";
const PROJECT_SUFFIX = ".pi/coding-tools.json";

/**
 * 按路径后缀给两层配置文件提供内容：`existsSync` 与 `readFileSync` 共用同一张表，
 * 这样共享 loader 的「缺失」与「读得到」两条分支都走真实形状。
 */
function mockConfigFiles(files: Partial<Record<"global" | "project", unknown>>): void {
	const contents: Record<string, string> = {};
	if (files.global !== undefined) contents[GLOBAL_SUFFIX] = JSON.stringify(files.global);
	if (files.project !== undefined) contents[PROJECT_SUFFIX] = JSON.stringify(files.project);
	const lookup = (path: string): string | undefined => {
		const normalized = path.replaceAll("\\", "/");
		for (const [suffix, content] of Object.entries(contents)) {
			if (normalized.endsWith(suffix)) return content;
		}
		return undefined;
	};
	vi.doMock("node:fs", () => ({
		existsSync: (path: string) => lookup(path) !== undefined,
		readFileSync: (path: string) => {
			const content = lookup(path);
			if (content === undefined) throw new Error("ENOENT");
			return content;
		},
	}));
}

describe("loadConfig", () => {
	afterEach(() => {
		vi.resetModules();
	});

	function mockHost(): void {
		vi.doMock("@earendil-works/pi-coding-agent", () => ({
			getAgentDir: () => "/nonexistent-agent-dir/agent",
			CONFIG_DIR_NAME: ".pi",
		}));
	}

	it("returns all-true defaults when no config files", async () => {
		mockHost();
		const { loadConfig } = await import("../src/config");
		const cfg = loadConfig("/nonexistent-cwd");
		expect(cfg).toEqual(baseTrue);
	});

	it("ignores legacy ls/find/grep keys", async () => {
		mockHost();
		mockConfigFiles({ project: { ls: false, find: false, grep: false } });
		const { loadConfig } = await import("../src/config");
		const cfg = loadConfig("/proj");
		expect(cfg).toEqual(baseTrue);
	});

	it("merges global then project (project wins)", async () => {
		mockHost();
		mockConfigFiles({
			global: { lsp_hover: false, lsp_symbols: false },
			project: { lsp_hover: true },
		});
		const { loadConfig } = await import("../src/config");
		const cfg = loadConfig("/proj");
		expect(cfg.lsp_hover).toBe(true); // project overrides global
		expect(cfg.lsp_symbols).toBe(false); // global only, not overridden by project
	});

	it("parses lsp block with disabled + servers", async () => {
		mockHost();
		mockConfigFiles({ project: { lsp: { disabled: true, servers: { clangd: { disabled: true } } } } });
		const { loadConfig } = await import("../src/config");
		const cfg = loadConfig("/proj");
		expect(cfg.lsp?.disabled).toBe(true);
		expect(cfg.lsp?.servers?.clangd?.disabled).toBe(true);
	});

	it("keeps global values when a project field is null (per-field ?? merge)", async () => {
		mockHost();
		mockConfigFiles({ global: { lsp_hover: false }, project: { lsp_hover: null } });
		const { loadConfig } = await import("../src/config");
		const cfg = loadConfig("/proj");
		expect(cfg.lsp_hover).toBe(false);
	});

	it("caches config per cwd", async () => {
		mockHost();
		mockConfigFiles({ global: { lsp_hover: false } });
		const nodeFs = await import("node:fs");
		const readSpy = vi.spyOn(nodeFs, "readFileSync");
		const { loadConfig } = await import("../src/config");
		loadConfig("/proj");
		const readsAfterFirst = readSpy.mock.calls.length;
		loadConfig("/proj");
		expect(readSpy.mock.calls.length).toBe(readsAfterFirst);
		readSpy.mockRestore();
	});
});
