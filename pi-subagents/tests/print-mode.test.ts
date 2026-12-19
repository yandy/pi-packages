import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lifecycle/create-subagent-session", async () => {
	const actual = await vi.importActual<typeof import("../src/lifecycle/create-subagent-session")>(
		"../src/lifecycle/create-subagent-session",
	);
	return {
		...actual,
		createSubagentSession: vi.fn(),
	};
});

import subagentsExtension from "../src/index";
import { createSubagentSession } from "../src/lifecycle/create-subagent-session";
import { createMockSession, createSubagentSessionStub, toSubagentSession } from "./helpers/mock-session";

function makePi(settings: unknown = {}) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const commands = new Map<string, any>();
	const eventHandlers = new Map<string, any>();
	const getSettings = vi.fn(() => settings);

	return {
		pi: {
			getSettings,
			registerMessageRenderer: vi.fn(),
			registerTool: vi.fn((tool: any) => {
				tools.set(tool.name, tool);
			}),
			registerCommand: vi.fn((name: string, definition: any) => commands.set(name, definition)),
			on: vi.fn((event: string, handler: any) => {
				handlers.set(event, handler);
			}),
			events: {
				emit: vi.fn(),
				on: vi.fn((event: string, handler: any) => {
					eventHandlers.set(event, handler);
					return vi.fn();
				}),
			},
			appendEntry: vi.fn(),
			sendMessage: vi.fn(() => {
				throw new Error("stale extension context");
			}),
		} as any,
		tools,
		handlers,
		commands,
		getSettings,
	};
}

function modelParameterDescription(tool: any): string {
	return tool?.parameters?.properties?.model?.description ?? "";
}

function makeHeadlessCtx() {
	return {
		hasUI: false,
		ui: {
			setStatus: vi.fn(),
			setWidget: vi.fn(),
		},
		cwd: "/tmp",
		model: undefined,
		modelRegistry: {
			find: vi.fn(),
			getAvailable: vi.fn(() => []),
		},
		sessionManager: {
			getSessionId: vi.fn(() => "session-1"),
			getSessionFile: vi.fn(() => "/sessions/parent.jsonl"),
			getBranch: vi.fn(() => []),
		},
	} as any;
}

let isolatedAgentDir: string;

beforeEach(() => {
	isolatedAgentDir = mkdtempSync(join(tmpdir(), "pi-subagents-print-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(isolatedAgentDir, { recursive: true, force: true });
});

describe("print mode background notifications", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("ignores stale-context errors from delayed completion nudges", async () => {
		vi
			.mocked(createSubagentSession)
			.mockResolvedValue(toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")));

		const { pi, tools, handlers } = makePi();
		subagentsExtension(pi);
		vi.useFakeTimers();

		// Fire session_start so runtime.currentCtx is populated for buildSnapshot
		const ctx = makeHeadlessCtx();
		await handlers.get("session_start")?.({}, ctx);

		const agentTool = tools.get("subagent");
		await agentTool.execute(
			"tool-call-1",
			{
				prompt: "reply done",
				description: "tiny child",
				subagent_type: "general-purpose",
				run_in_background: true,
			},
			undefined,
			undefined,
			makeHeadlessCtx(),
		);

		await vi.advanceTimersByTimeAsync(100); // smart-join batch debounce
		await vi.advanceTimersByTimeAsync(200); // notification hold window

		expect(pi.sendMessage).toHaveBeenCalled();

		await handlers.get("session_shutdown")?.({}, makeHeadlessCtx());
	});
});

describe("session_start settings loading", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("does not read host settings during extension factory", () => {
		const { pi, getSettings } = makePi();
		subagentsExtension(pi);
		expect(getSettings).not.toHaveBeenCalled();
	});

	it("loads settings on the first session_start and re-registers AgentTool with tiers", async () => {
		const settings = {
			extensionSettings: {
				"pi-subagents": {
					maxConcurrent: 9,
					modelTiers: { fast: "deepseek-flash" },
				},
			},
		};
		const { pi, tools, handlers, commands, getSettings } = makePi(settings);
		subagentsExtension(pi);

		const agentRegistrations = () =>
			pi.registerTool.mock.calls.filter(([definition]: [any]) => definition.name === "subagent");
		expect(agentRegistrations()).toHaveLength(1);
		expect(modelParameterDescription(tools.get("subagent"))).not.toContain("Configured tier aliases");

		const ctx = makeHeadlessCtx();
		await handlers.get("session_start")?.({}, ctx);

		expect(getSettings).toHaveBeenCalledOnce();
		expect(agentRegistrations()).toHaveLength(2);
		expect(modelParameterDescription(tools.get("subagent"))).toContain(
			'model: "fast" → deepseek-flash',
		);

		const notify = vi.fn();
		await commands.get("subagents:settings").handler("", { ...ctx, ui: { ...ctx.ui, notify } });
		const summary = notify.mock.calls[0][0] as string;
		expect(summary).toContain("Max concurrency: 9");
		expect(summary).toContain("deepseek-flash");

		await handlers.get("session_start")?.({}, ctx);
		expect(getSettings).toHaveBeenCalledOnce();
		expect(agentRegistrations()).toHaveLength(2);

		await handlers.get("session_shutdown")?.({}, ctx);
	});
});

describe("operator prompt default silence", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["tui", "rpc", "print", "json"])("emits no legacy declaration for settings UI: %s", async (mode) => {
		const { pi, commands } = makePi();
		subagentsExtension(pi);
		pi.events.emit.mockClear();
		const ctx = {
			...makeHeadlessCtx(),
			mode,
			hasUI: mode === "tui" || mode === "rpc",
			ui: {
				...makeHeadlessCtx().ui,
				select: vi.fn().mockResolvedValue(undefined),
				input: vi.fn(),
				notify: vi.fn(),
			},
		};

		await commands.get("subagents:settings").handler("", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(ctx.ui.select).not.toHaveBeenCalled();
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(pi.events.emit).not.toHaveBeenCalled();
	});
});
