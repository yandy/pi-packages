import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ACTION_ERROR = new Error(
	"Extension runtime not initialized. Action methods cannot be called during extension loading.",
);

const DEFAULT_SETTINGS = {
	extensionSettings: {
		"pi-coding-tools": { lsp_symbols: false },
		"pi-web-tools": { websearch: { provider: "exa" } },
	},
};

function makeLoadingPi(settings: unknown = DEFAULT_SETTINGS) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	return {
		handlers,
		on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event)?.push(handler);
		}),
		registerTool: vi.fn<(def: { name: string }) => void>(),
		getSettings: vi.fn<() => unknown>(() => settings),
		// 模拟真实 pi：加载期间 action methods 抛错
		getActiveTools: vi.fn<() => string[]>(() => {
			throw ACTION_ERROR;
		}),
		setActiveTools: vi.fn<(_tools: string[]) => void>(() => {
			throw ACTION_ERROR;
		}),
	};
}

describe("extension factory", () => {
	let projectDir: string;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "ext-factory-"));
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("does not call action methods or getSettings during factory load", async () => {
		const pi = makeLoadingPi();

		const mod = await import("../index");
		const factory = mod.default;

		// 如果工厂在加载期间调用了 getActiveTools/setActiveTools/getSettings，
		// 上面 mock 的抛错或断言会失败。
		expect(() => factory(pi as never)).not.toThrow();
		expect(pi.getSettings).not.toHaveBeenCalled();

		// 验证：将 refreshTools 推迟到了 session_start
		const sessionStartHandlers = pi.handlers.get("session_start");
		expect(sessionStartHandlers).toBeDefined();
		expect(sessionStartHandlers?.length).toBe(1);
	});

	it("applies pi.getSettings() tool switches when session_start fires", async () => {
		const pi = makeLoadingPi();

		const mod = await import("../index");
		const factory = mod.default;
		factory(pi as never);

		// 模拟 runtime 初始化完成：action methods 不再抛错；grep 由 pi 自身/其他扩展激活
		pi.getActiveTools.mockReturnValue(["read", "bash", "edit", "write", "grep"]);
		pi.setActiveTools.mockImplementation(() => {});

		const sessionStartHandler = pi.handlers.get("session_start")?.[0];
		if (!sessionStartHandler) throw new Error("expected session_start handler");
		await sessionStartHandler({} as never, { cwd: projectDir } as never);

		expect(pi.getSettings).toHaveBeenCalledTimes(1);

		// refreshTools 只应管理自定义工具，且不得关闭别人激活的 grep
		expect(pi.setActiveTools).toHaveBeenCalled();
		const activeTools: string[] = pi.setActiveTools.mock.calls[0][0];
		for (const name of ["ast_grep_search", "ast_grep_replace", "lsp_hover", "lsp_navigate"]) {
			expect(activeTools).toContain(name);
		}
		expect(activeTools).not.toContain("lsp_symbols");
		expect(activeTools).toContain("grep");
		expect(activeTools).not.toContain("ls");
		expect(activeTools).not.toContain("find");
	});

	it("registers all five tools", async () => {
		const pi = makeLoadingPi();

		const mod = await import("../index");
		const factory = mod.default;
		factory(pi as never);

		const names = pi.registerTool.mock.calls.map((c: unknown[]) => (c[0] as { name: string }).name);
		expect(names).toContain("ast_grep_search");
		expect(names).toContain("ast_grep_replace");
		expect(names).toContain("lsp_symbols");
		expect(names).toContain("lsp_hover");
		expect(names).toContain("lsp_navigate");
		expect(names).toHaveLength(5);
	});

	it("registers session_shutdown handler", async () => {
		const pi = makeLoadingPi();

		const mod = await import("../index");
		const factory = mod.default;
		factory(pi as never);

		const shutdownHandlers = pi.handlers.get("session_shutdown");
		expect(shutdownHandlers).toBeDefined();
		expect(shutdownHandlers?.length).toBe(1);
	});
});
