import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	clipTitle,
	formatAck,
	isBlocked,
	listTodos,
	reconstructTodos,
	setTodos,
	type TodoDraft,
	type TodoItem,
	type TodoResult,
	updateTodo,
} from "./src/todo-store.js";
import { TodoView } from "./src/todo-view.js";
import { formatReminder, ReminderScheduler } from "./src/reminder.js";
import { formatProgress, renderWidgetLines, TodoWidget } from "./src/widget.js";

// 编辑器上方 widget 的 slot id（值就是本包的标识）。
const PACKAGE_ID = "pi-todo";

interface TodoDetails {
	action: "set" | "update" | "list";
	todos: TodoItem[];
	error?: string;
}

export default function (pi: ExtensionAPI) {
	let todos: TodoItem[] = [];
	// 看板漂移的计时器：模型跑到「模型自己都不记得还有张板」时才提醒一次（指数退避）。
	const nagger = new ReminderScheduler();

	const refreshWidget = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		// 隐藏规则：无任务或全部完成
		if (todos.length === 0 || todos.every((t) => t.status === "done")) {
			ctx.ui.setWidget(PACKAGE_ID, undefined);
			return;
		}
		// TUI 用组件形式：只有组件能拿到 render(width)，才能按显示宽度裁行。
		// 其它模式（RPC）忽略工厂函数，退回字符串数组；那里由客户端自己排版，不需要我们截断。
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(PACKAGE_ID, (_tui, theme) => new TodoWidget(todos, theme));
			return;
		}
		ctx.ui.setWidget(PACKAGE_ID, renderWidgetLines(todos, ctx.ui.theme, {}) ?? undefined);
	};

	// Reconstruct branch-safe state from tool-result details on (re)start / tree navigation.
	const reconstructState = (ctx: ExtensionContext) => {
		todos = reconstructTodos(ctx.sessionManager.getBranch());
		refreshWidget(ctx);
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// 计数只在这里累加：turn_end 自 pi 0.87.0 起可返回结果，但本包的注入点是 context_with_system（见下），计数与注入分离。
	pi.on("turn_end", async () => {
		nagger.onTurn();
	});

	// 注入点用 context_with_system：它每次 provider 请求都会跑，且结果只作用于本次请求（不落 session），
	// 所以不会像 T3-B 的 before_agent_start 快照那样在长 run 里累积出多份互相矛盾的「当下状态」。
	// 不能用 context：它的 handler 只看到不含 system 消息的会话，一旦返回改动后的列表，宿主就把所有
	// system 消息（含工具集中途变更时插入的更新）回放成一条头部消息，带提醒的那次请求因此丢失已缓存的前缀。
	// context_with_system 收到含 system 消息的完整会话且原样发出：只在末尾追加一条，既有消息的位置与内容不动。
	// 返回新数组而不原地改 event.messages：宿主发出的是返回值；传入的数组是不是会话的克隆属于宿主实现细节，本包不依赖它。
	pi.on("context_with_system", async (event) => {
		const staleTurns = nagger.takeDue();
		if (staleTurns === undefined) return;
		const text = formatReminder(todos, staleTurns);
		// 板子空了、全绿或全被阻塞：这次到期作废，不追加任何消息（连缓存都不碰）。
		if (!text) return;
		return {
			messages: [
				...event.messages,
				{ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() },
			],
		};
	});

	const TodoParams = Type.Object({
		action: Type.String({ enum: ["set", "update", "list"] }),
		items: Type.Optional(
			Type.Array(
				Type.Object({
					title: Type.String(),
					status: Type.String({ enum: ["pending", "in_progress", "done"] }),
					blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Ids that must be done first." })),
				}),
			),
		),
		// 只给「不显而易见」的字段写描述（R2/R5）：其余靠名字与 enum 自明，再写就是重复付费。
		id: Type.Optional(Type.String({ description: "Exact task id as shown by list/set (e.g. 3 — not a title)." })),
		status: Type.Optional(Type.String({ enum: ["pending", "in_progress", "done"] })),
		title: Type.Optional(Type.String()),
		blockedBy: Type.Optional(
			Type.Array(Type.String(), { description: "Ids that must be done first (replaces the list)." }),
		),
	});

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Track a task list for the current session.\n" +
			'"set" replaces the whole list with items {title, status: pending|in_progress|done, blockedBy?: ids} and returns it. ' +
			"The tool owns ids: it assigns 1..n by position and renumbers them on every set, so never include an id in set's items.\n" +
			'"update" changes one task by its exact id (status / title / blockedBy) and returns progress, the next task, and any other tasks still in flight.\n' +
			'"list" returns the current list.\n' +
			"blockedBy gates tasks: next in the ack skips them and marks (blocked by #x).",
		promptSnippet: "Track a task list (set/update/list); keep statuses current",
		promptGuidelines: [
			'Use todo to plan multi-step work: action "set" lists all tasks up front.',
			"Mark a task in_progress before starting it; keep exactly one in_progress unless tasks really run concurrently (e.g. one per dispatched subagent).",
			"Mark a task done as soon as it passes — never batch completions to the end of the run.",
			'Call todo action "list" when you need the current ids or statuses — the extension does not re-send the list on its own.',
		],
		parameters: TodoParams,

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", args.action);
			if (args.action === "update" && args.id) text += ` ${theme.fg("accent", args.id)}`;
			if (args.action === "set" && args.items) text += ` ${theme.fg("dim", `(${args.items.length} items)`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as TodoDetails | undefined;
			if (details?.error) {
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}
			if (!details) {
				const text = result.content?.[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if (details.action === "list" || details.action === "set") {
				if (details.todos.length === 0) {
					return new Text(theme.fg("dim", "No todos"), 0, 0);
				}
				const done = details.todos.filter((t) => t.status === "done").length;
				let out = theme.fg("muted", `${done}/${details.todos.length} done`);
				const display = expanded ? details.todos : details.todos.slice(0, 8);
				for (const t of display) {
					const icon = isBlocked(details.todos, t)
						? "🔒"
						: t.status === "done"
							? "✓"
							: t.status === "in_progress"
								? "◉"
								: "○";
					const label = t.status === "done" ? theme.strikethrough(theme.fg("dim", t.title)) : theme.fg("text", t.title);
					out += `\n${icon} ${theme.fg("accent", t.id.slice(0, 4))} ${label}`;
				}
				if (!expanded && details.todos.length > 8) {
					out += `\n${theme.fg("dim", `... ${details.todos.length - 8} more`)}`;
				}
				return new Text(out, 0, 0);
			}

			// update：ack 自带状态图标，不能再拼前缀，否则渲染出两个 ✓
			const text = result.content?.[0];
			return new Text(theme.fg("success", text?.type === "text" ? text.text : ""), 0, 0);
		},

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// 任何一次 todo 调用（含报错）都算「模型还在照看这张板」：重启计时并清空退避。
			nagger.onTodoCall();
			let result: TodoResult;
			// set 会重编号：先记下上一张板上谁在飞，否则父会话手里的 id 会静默失效
			const preInFlight = todos.filter((t) => t.status === "in_progress");

			switch (params.action) {
				case "set": {
					result = setTodos((params.items ?? []) as TodoDraft[]);
					break;
				}
				case "update": {
					if (!params.id) {
						result = { todos: [...todos], error: "id is required for update" };
					} else {
						result = updateTodo(todos, params.id, {
							status: params.status as TodoItem["status"] | undefined,
							title: params.title,
							blockedBy: params.blockedBy,
						});
					}
					break;
				}
				default: {
					result = { todos: [...todos] };
					break;
				}
			}

			if (!result.error) {
				todos = result.todos;
			}

			refreshWidget(ctx);

			const text =
				result.error ?? (params.action === "update" ? formatAck(todos, result.id ?? params.id ?? "") : listTodos(todos));
			// 并行派发最常见的误操作：任务还在跑就重新规划。不拦（set 的语义就是整表替换），
			// 但必须点名刚刚失效的 id，让模型能重新对齐。
			const warning =
				!result.error && params.action === "set" && preInFlight.length > 0
					? `\n⚠ ids renumbered by this set; previously in flight: ${preInFlight
							.map((t) => `#${t.id} ${clipTitle(t.title)}`)
							.join(", ")}. Re-mark them with their new ids if they are still running.`
					: "";
			return {
				content: [{ type: "text", text: text + warning }],
				details: { action: params.action, todos: [...todos], error: result.error } as TodoDetails,
			};
		},
	});

	// 常驻 widget 只做摘要；全量清单按需打开（overlay 由用户主动关闭）。
	pi.registerCommand("todos", {
		description: "Show the full todo list",
		handler: async (_args, ctx) => {
			if (todos.length === 0) {
				ctx.ui.notify("No todos", "info");
				return;
			}
			// RPC/print 模式没有终端组件：降级为一条通知，而不是静默失败。
			if (ctx.mode !== "tui") {
				ctx.ui.notify(`${formatProgress(todos)}\n${listTodos(todos)}`, "info");
				return;
			}
			await ctx.ui.custom<void>(
				(tui, theme, keybindings, done) => new TodoView(todos, theme, tui, keybindings, () => done()),
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: "92%", minWidth: 40, maxHeight: "85%", margin: 1 },
				},
			);
		},
	});
}
