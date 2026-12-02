import { beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../index.js";
import type { TodoItem } from "../src/todo-store.js";

// 与 tests/widget.test.ts 同形的最小 Theme stub。
const theme = { fg: (_n: string, t: string) => t, bold: (t: string) => t, strikethrough: (t: string) => t } as any;

/**
 * 捕获扩展注册的工具与事件处理器。index.ts 的默认导出把 todos 关在闭包里，
 * 所以每个用例（或每条「session」）都要重新调用一次 extension 拿新实例。
 */
function createHarness(getBranch: () => unknown[] = () => []) {
	const tools: any[] = [];
	const handlers: Record<string, Array<(event: any, ctx: any) => any>> = {};
	const commands: Record<string, any> = {};
	const emit = vi.fn();
	const pi = {
		registerTool: (def: any) => tools.push(def),
		registerCommand: (name: string, def: any) => {
			commands[name] = def;
		},
		on: (event: string, handler: any) => {
			(handlers[event] ??= []).push(handler);
			return () => {};
		},
		events: { emit },
	};
	// hasUI=false 时 refreshWidget 直接返回，无需 stub 更多 UI。
	const ctx = { hasUI: false, sessionManager: { getBranch }, ui: { setWidget: vi.fn(), theme } };
	extension(pi as any);
	return { tools, handlers, commands, ctx, emit };
}

let tools: any[];
let handlers: Record<string, Array<(event: any, ctx: any) => any>>;
let commands: Record<string, any>;
let ctx: any;
let emit: ReturnType<typeof vi.fn>;
beforeEach(() => {
	({ tools, handlers, commands, ctx, emit } = createHarness());
});

const run = (params: Record<string, unknown>, id = "call", uiCtx: any = ctx) =>
	tools[0].execute(id, params, undefined, undefined, uiCtx);

describe("prompt", () => {
	it("keeps the description to the API contract only", () => {
		const def = tools[0];
		expect(def.description).toContain("The tool owns ids");
		expect(def.description).toContain("exact id");
		expect(def.description).not.toContain("uuid");
		// 行为规则归 promptGuidelines，description 不抢它们的活
		expect(def.description).not.toContain("IMMEDIATELY");
		expect(def.description).not.toContain("batch");
		expect(def.description).not.toContain("Exactly one");
		// T3-B 之后这句话已经不成立，不能留在提示词里
		expect(def.description).not.toContain("NOT re-shown");
		// spec 2026-10-30：set 的 items 没有 id 字段（旧文案“never pass an id” 与下一句
		// “update 用精确 id” 相互矛盾），且 blockedBy 的语义原本在任何通道都没解释。
		expect(def.description).toContain("never include an id in set's items");
		expect(def.description).toContain("blockedBy");
		expect(def.parameters.properties.id.description).toContain("Exact task id");
		expect(def.parameters.properties.items.items.properties.blockedBy.description).toContain("done first");
		expect(def.description.length).toBeLessThan(700);
	});

	it("puts the behavioral rules in guidelines without repeating the description", () => {
		expect(tools[0].promptGuidelines).toEqual([
			'Use todo to plan multi-step work: action "set" lists all tasks up front.',
			"Mark a task in_progress before starting it; keep exactly one in_progress unless tasks really run concurrently (e.g. one per dispatched subagent).",
			"Mark a task done as soon as it passes — never batch completions to the end of the run.",
			'Call todo action "list" when you need the current ids or statuses — the extension does not re-send the list on its own.',
		]);
		const repeated = tools[0].promptGuidelines.filter((g: string) => tools[0].description.includes(g));
		expect(repeated).toEqual([]);
	});
});

describe("todo tool execute", () => {
	it("update returns an ack instead of a bare OK", async () => {
		await run({
			action: "set",
			items: [
				{ id: "1", title: "写单测", status: "pending" },
				{ id: "2", title: "修 CI", status: "pending" },
			],
		});
		const result = await run({ action: "update", id: "1", status: "done" });
		expect(result.content[0].text).toBe("✓ #1 写单测 done (1/2 done) · next: #2 修 CI");
	});

	it("warns when set renumbers ids while work is in flight", async () => {
		await run({
			action: "set",
			items: [
				{ title: "A", status: "pending" },
				{ title: "B", status: "pending" },
			],
		});
		await run({ action: "update", id: "2", status: "in_progress" }, "c2");
		const r = await run({ action: "set", items: [{ title: "C", status: "pending" }] }, "c3");
		expect(r.content[0].text).toContain("ids renumbered");
		expect(r.content[0].text).toContain("#2 B");
	});

	it("stays quiet when nothing was in flight", async () => {
		await run({ action: "set", items: [{ title: "A", status: "pending" }] });
		const r = await run({ action: "set", items: [{ title: "B", status: "pending" }] }, "c2");
		expect(r.content[0].text).not.toContain("renumbered");
	});

	it("set still returns the whole list", async () => {
		const result = await run({ action: "set", items: [{ id: "1", title: "写单测", status: "pending" }] });
		expect(result.content[0].text).toContain("○ #1 写单测");
	});
});

describe("tool schema", () => {
	it("does not accept items[].id at all (ids belong to the tool)", () => {
		const itemSchema = (tools[0].parameters.properties.items as any).items;
		expect(itemSchema.properties.id).toBeUndefined();
		expect(itemSchema.required).toContain("title");
		expect(itemSchema.required).toContain("status");
	});
});

describe("parallel dispatch", () => {
	// 不真起 subagent：只验两个硬性要求——能同时挂两个 in_progress，且 next 从不推荐已在飞的任务。
	// 走 tools[0].execute 而不是直接调 store，所以这是「模型看到的东西」那一层的断言。
	it("holds two tasks in flight and never re-suggests one as next", async () => {
		await run({
			action: "set",
			items: [
				{ title: "读 README", status: "pending" },
				{ title: "数文件", status: "pending" },
				{ title: "报告", status: "pending" },
			],
		});

		const first = await run({ action: "update", id: "1", status: "in_progress" }, "d1");
		expect(first.content[0].text).toBe("◉ #1 读 README in_progress (0/3 done · 2 pending)");

		const second = await run({ action: "update", id: "2", status: "in_progress" }, "d2");
		expect(second.content[0].text).toBe(
			"◉ #2 数文件 in_progress (0/3 done · 1 pending) · ◉ also in flight: #1 读 README",
		);

		// 两个同时 in_progress 合法，list 也能看到
		const board = await run({ action: "list" }, "d3");
		expect(board.content[0].text).toBe("◉ #1 读 README\n◉ #2 数文件\n○ #3 报告");

		// #1 完成后，next 必须是唯一还没在飞的 #3，而不是已被别人占着的 #2
		const done = await run({ action: "update", id: "1", status: "done" }, "d4");
		expect(done.content[0].text).toBe(
			"✓ #1 读 README done (1/3 done) · next: #3 报告 · ◉ still in flight: #2 数文件",
		);
	});

	it("reports in flight instead of a next when everything left is occupied", async () => {
		await run({
			action: "set",
			items: [
				{ title: "A", status: "in_progress" },
				{ title: "B", status: "pending" },
			],
		});
		const second = await run({ action: "update", id: "2", status: "in_progress" }, "e1");
		expect(second.content[0].text).toBe("◉ #2 B in_progress (0/2 done) · ◉ also in flight: #1 A");
		const r = await run({ action: "update", id: "1", status: "done" }, "e2");
		expect(r.content[0].text).toBe("✓ #1 A done (1/2 done) · ◉ still in flight: #2 B");
	});
});

describe("context injection", () => {
	// T3-B（before_agent_start 注入 <todo-state> 快照）已于 0.2.0 发布前删除：价值未被证明，
	// 且每轮一份会累积出「冒充当下、实为过去」的矛盾快照。见 spec「决策变更三」。
	// 这条断言仍是回归门：快照式注入不得复活，提醒只能走 context_with_system（请求级、不落 session）。
	it("registers no before_agent_start handler", () => {
		expect(handlers["before_agent_start"]).toBeUndefined();
	});

	it("counts turns on turn_end but injects only through context_with_system", () => {
		expect(Object.keys(handlers).sort()).toEqual(["context_with_system", "session_start", "session_tree", "turn_end"]);
	});
});

describe("stale-board reminder", () => {
	const SYSTEM = { role: "system", content: "You are pi.", timestamp: 0 };
	// context_with_system 收到的总是以 system 开头的完整会话，默认夹具也按这个形状来。
	const LAST = (n: number) => [SYSTEM, ...Array.from({ length: n }, (_, i) => ({ role: "user", content: `m${i}` }))];
	// 模型的每个 assistant 轮 = 一次 turn_end。注意要真的跑 n 轮，不是「每个 handler 跑一次」。
	const turns = async (n: number) => {
		for (let i = 0; i < n; i++) {
			await Promise.all(handlers.turn_end.map((h) => h({ type: "turn_end", turnIndex: i }, ctx)));
		}
	};
	// context_with_system 每次 provider 请求都跑一遍（含同一轮内的多次请求），所以注入是请求级的。
	// 先断言 handler 存在：否则「不注入」类用例会在钩子改名后空过。
	const request = async (messages: any = LAST(2)) => {
		const handler = handlers.context_with_system?.[0];
		expect(handler, "the reminder must be injected through context_with_system").toBeDefined();
		return handler?.({ type: "context_with_system", messages }, ctx);
	};

	it("says nothing while the clock has not run out", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "in_progress" }] });
		await turns(3);
		expect(await request()).toBeUndefined();
	});

	it("injects one user-role reminder naming the stale in-progress task", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "in_progress" }] });
		await turns(5);
		const result: any = await request();
		expect(result.messages).toHaveLength(4);
		const injected = result.messages.at(-1);
		expect(injected.role).toBe("user");
		expect(injected.content[0].text).toContain("#1 Ship it");
		expect(injected.content[0].text).toContain("5 turns");
		// 不改写已有消息：context_with_system 的返回值被原样发出，动了就是在改这次请求本身。
		expect(result.messages.slice(0, -1)).toEqual(LAST(2));
	});

	it("appends after the full transcript and leaves a mid-conversation system update where it was", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "in_progress" }] });
		await turns(5);
		// 一次工具回合之后、下一次 provider 请求之前的完整会话：context_with_system 收到的就是这种含
		// system 消息的列表，中间那条是工具集中途变化时宿主插入的更新。
		// fake pi 看不到宿主侧的「回放折叠」（那是 context 路径上宿主自己的行为）：保住前缀由「注册在
		// context_with_system」与「只在末尾追加」共同保证，前者由上面的 key-set 断言钉住。
		const toolUpdate = { role: "system", content: "", toolsAdded: [{ name: "lsp" }], timestamp: 2 };
		const transcript = [
			SYSTEM,
			{ role: "user", content: "hi", timestamp: 1 },
			toolUpdate,
			{ role: "assistant", content: [], stopReason: "toolUse", timestamp: 3 },
			{
				role: "toolResult",
				content: [{ type: "text", text: "ok" }],
				toolCallId: "c-1",
				toolName: "read",
				isError: false,
				timestamp: 4,
			},
		];
		const result: any = await request(transcript);
		// 只在末尾多一条：既有消息逐条同一、位置不变（中途的 system 更新仍在下标 2），已缓存的前缀才得以复用。
		expect(result.messages).toHaveLength(transcript.length + 1);
		expect(result.messages.slice(0, -1)).toEqual(transcript);
		expect(result.messages[2]).toEqual(toolUpdate);
		// 不原地修改传入的数组：它是不是会话的克隆属于宿主实现细节。
		expect(transcript).toHaveLength(5);
		expect(result.messages.at(-1).role).toBe("user");
		expect(result.messages.at(-1).content[0].text).toContain("#1 Ship it");
	});

	it("goes quiet again as soon as the model touches the board", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "in_progress" }] });
		await turns(5);
		expect(await request()).toBeDefined();
		await run({ action: "update", id: "1", status: "done" }, "c2");
		await turns(4);
		expect(await request()).toBeUndefined();
	});

	it("never reminds on an empty or fully-done board", async () => {
		await turns(30);
		expect(await request()).toBeUndefined();
		await run({ action: "set", items: [{ title: "Ship it", status: "done" }] });
		await turns(30);
		expect(await request()).toBeUndefined();
	});
});

describe("todo tool renderResult", () => {
	const todos: TodoItem[] = [
		{ id: "1", title: "写单测", status: "done" },
		{ id: "2", title: "修 CI", status: "done" },
		{ id: "3", title: "更新文档", status: "pending" },
	];
	const ack = "✓ #2 修 CI done (2/3 done) · next: #3 更新文档";

	it("renders the update ack without adding a second status marker", () => {
		const result = { content: [{ type: "text", text: ack }], details: { action: "update", todos } };
		const rendered = tools[0].renderResult(result, { expanded: false }, theme, {}).render(200).join("\n");
		expect(rendered.match(/✓/g)?.length).toBe(1);
		expect(rendered).toContain("#2 修 CI done");
	});
});

describe("widget wiring", () => {
	const widgetCtx = (setWidget: any, mode = "tui") => ({
		hasUI: true,
		mode,
		sessionManager: { getBranch: () => [] },
		ui: { setWidget, theme },
	});

	it("hands pi a component so the widget truncates to the terminal width itself", async () => {
		const setWidget = vi.fn();
		await run({ action: "set", items: [{ title: "Ship it", status: "pending" }] }, "c1", widgetCtx(setWidget));

		const [key, content] = setWidget.mock.calls.at(-1) ?? [];
		expect(key).toBe("pi-todo");
		expect(typeof content).toBe("function");
		const lines = content({ terminal: { rows: 24, columns: 80 } }, theme).render(40);
		expect(lines.join("\n")).toContain("Ship it");
	});

	it("falls back to plain lines outside the TUI, where component factories are ignored", async () => {
		const setWidget = vi.fn();
		await run({ action: "set", items: [{ title: "Ship it", status: "pending" }] }, "c3", widgetCtx(setWidget, "rpc"));

		const [key, content] = setWidget.mock.calls.at(-1) ?? [];
		expect(key).toBe("pi-todo");
		expect(Array.isArray(content)).toBe(true);
		expect(content.join("\n")).toContain("Ship it");
	});

	it("hides the widget once every todo is done", async () => {
		const setWidget = vi.fn();
		await run(
			{ action: "set", items: [{ title: "Ship it", status: "done" }] },
			"c2",
			widgetCtx(setWidget),
		);
		expect(setWidget).toHaveBeenLastCalledWith("pi-todo", undefined);
	});
});

describe("command /todos", () => {
	it("is registered with a description", () => {
		expect(commands.todos?.description).toBeTruthy();
	});

	it("tells the user when the board is empty", async () => {
		const notify = vi.fn();
		const custom = vi.fn();
		await commands.todos.handler("", { mode: "tui", hasUI: true, ui: { notify, custom, theme } });
		expect(notify).toHaveBeenCalledWith("No todos", "info");
		expect(custom).not.toHaveBeenCalled();
		expect(emit).not.toHaveBeenCalled();
	});

	it("falls back to a notification outside the TUI", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "pending" }] });
		const notify = vi.fn();
		const custom = vi.fn();
		await commands.todos.handler("", { mode: "rpc", hasUI: true, ui: { notify, custom, theme } });
		expect(notify.mock.calls.at(-1)?.[0]).toContain("Ship it");
		expect(custom).not.toHaveBeenCalled();
		expect(emit).not.toHaveBeenCalled();
	});

	it("opens an overlay with the full list in the TUI", async () => {
		await run({ action: "set", items: [{ title: "Ship it", status: "pending" }] });
		const calls: string[] = [];
		const custom = vi.fn((_factory: any, _options: any) => {
			calls.push("custom");
			return Promise.resolve(undefined);
		});
		await commands.todos.handler("", { mode: "tui", hasUI: true, ui: { notify: vi.fn(), custom, theme } });

		expect(calls).toEqual(["custom"]);
		expect(emit).not.toHaveBeenCalled();
		expect(custom).toHaveBeenCalledTimes(1);
		const [factory, options] = custom.mock.calls[0] as [any, any];
		expect(options.overlay).toBe(true);
		expect(options.overlayOptions?.maxHeight).toBe("85%");
		const component = factory({ terminal: { rows: 24, columns: 80 } }, theme, undefined, () => {});
		expect(component.render(60).join("\n")).toContain("Ship it");
	});
});
