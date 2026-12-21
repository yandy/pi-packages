import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { NON_TUI_APPROVAL_DEADLINE_MS } from "../../src/approval-dialog";
import { DEFAULT_SANDBOX_CONFIG, resetSandboxConfigCache } from "../../src/config";
import { getDenialLedger, resetDenialLedgerForTests } from "../../src/denial-ledger";
import { createPermissionState } from "../../src/permission";
import { resolveCall } from "../../src/tools";
import { processHasUI, resetConfigWarningStateForTests, takeConfigWarnings } from "../../src/config-warnings";
import { getEscalationBroker, resetEscalationBrokerForTests } from "../../src/escalation-broker";
import { resetProactiveEscalationLimiterForTests } from "../../src/proactive-escalation-limiter";
import { processPermissionState, type PermissionState } from "../../src/permission";
import { resetRunnerCache, skillPathsFor } from "../../src/backends";
import { type Host, hostFor } from "../../src/host";
import { resetToolStoragePlanCache } from "../../src/tool-storage/detect";

/**
 * 注册面：win32 上本包额外覆盖注册受限的 powershell（判据是宿主适配器的 registerPowerShellTool，
 * 见 src/tools.ts 与 index.ts 的 `tools.powershell !== undefined`），其余平台只有三个基础工具。
 * 默认导出按运行中的宿主装配，所以期望值同样按运行中的宿主推导。
 * 名字已按字母序排好，可直接与 tools.sort() 做精确清单比对。
 */
function registeredToolNames(): string[] {
	return process.platform === "win32"
		? ["bash", "edit", "powershell", "write"]
		: ["bash", "edit", "write"];
}

/**
 * 命令注册面：win32 上多一条 `/sandbox-release`（由 windows-acl 后端定义的 contribute 注册）。
 * 与 `registeredToolNames()` 同理按运行中的宿主推导；注册顺序固定为 /permission 在前。
 */
function registeredCommandNames(): string[] {
	return process.platform === "win32" ? ["permission", "sandbox-release"] : ["permission"];
}

let dir: string;
/** 当前 global `extensionSettings.pi-sandbox`；patch 只改指定字段，模拟手工编辑同一命名空间。 */
let sandboxSettings: Record<string, unknown> = {};

function persistSandboxSettings() {
	writeFileSync(
		join(dir, "agent", "settings.json"),
		JSON.stringify({ extensionSettings: { "pi-sandbox": sandboxSettings } }),
	);
}

function writeSandboxSettings(settings: Record<string, unknown>) {
	sandboxSettings = { ...settings };
	persistSandboxSettings();
}

function patchSandboxSettings(patch: Record<string, unknown>) {
	Object.assign(sandboxSettings, patch);
	persistSandboxSettings();
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "idx-"));
	sandboxSettings = {};
	mkdirSync(join(dir, "agent"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
	vi.stubEnv("PATH", "");
	vi.stubEnv("HOME", join(dir, "home"));
	vi.stubEnv("USERPROFILE", join(dir, "home"));
	// 会话 temp 根跟随 os.tmpdir()（spec 2026-12-02 §3）：三个变量都隔离，测试不触碰真实 temp 的 pi-sandbox-* 基目录。
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, join(dir, "tmp"));
	mkdirSync(join(dir, "tmp")); // 既有判例在 tmpdir() 下建夹具；pi-sandbox-* 基目录由被测代码按需创建
	resetToolStoragePlanCache();
	resetRunnerCache();
	resetConfigWarningStateForTests(); // 配置告警的缓冲/出口/进程级 UI 标志都是进程状态
});
afterEach(() => {
	processPermissionState.override = null; // C1：模块单例跨测试复位
	for (const state of freshPermissionStates.splice(0)) state.override = null; // T15 修订：resetModules 后重取的新实例同样复位
	resetEscalationBrokerForTests(); // 审批通道注册表同为进程级单例，必须复位
	resetDenialLedgerForTests();
	resetProactiveEscalationLimiterForTests(); // 主动提权令牌桶也是进程级单例
	resetSandboxConfigCache();
	resetToolStoragePlanCache();
	resetConfigWarningStateForTests();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/**
 * T15 修订（测试隔离）：状态行用例在 `vi.resetModules()` 之后 `await import("../../index")` 会重求值
 * 整张模块图，命令处理器读的是**新**模块实例里的 `src/permission` 单例，而文件顶部静态导入的
 * `processPermissionState` 是初始实例的绑定。本仓当前把单例挂 globalThis（`PERMISSION_STATE_KEY`），
 * 两个实例恰好是同一个对象，override 事实上生效；但这层共享是隐式的——若单例改回模块级变量，
 * override 会静默失效，status 退回配置默认模式并触发真实 runner 探测（`selectRunner`）。所以这里显式
 * “resetModules → 重取新单例 → 设 override → 再 import 扩展”，并登记新实例供 afterEach 复位。
 */
const freshPermissionStates: PermissionState[] = [];
async function importIndexWithDangerFullAccessOverride() {
	vi.resetModules();
	const { processPermissionState: fresh } = await import("../../src/permission");
	fresh.override = "danger-full-access";
	freshPermissionStates.push(fresh);
	return (await import("../../index")).createSandboxExtension;
}

type CommandHandler = (args: string, ctx: { ui: { notify: ReturnType<typeof vi.fn> }; cwd?: string; sessionManager?: { getSessionId(): string }; isProjectTrusted?: () => boolean }) => Promise<void>;
type HookHandler = (event: unknown, ctx: unknown) => void;

/**
 * 造假 pi：记录注册的工具/命令/hook 与事件订阅。
 * 2026-09-30 起 index.ts 会注册生命周期 hook 与两个子会话事件订阅，
 * 所以旧版的「pi.on 一被调用就抛错」断言已作废（registerFlag 的禁令保留）。
 * definitions 保留工具定义本体：经扩展工厂走真实工具链的用例直接调它们的 execute。
 */
function makeFakePi() {
	const tools: string[] = [];
	const definitions: Record<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }> = {};
	const commands: string[] = [];
	const commandHandlers: Record<string, { handler: CommandHandler }> = {};
	const hooks: Record<string, HookHandler> = {};
	const channels: Record<string, (data: unknown) => void> = {};
	const fakePi = {
		registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			tools.push(t.name);
			definitions[t.name] = t;
		},
		registerCommand: (name: string, cmd: { handler: CommandHandler }) => {
			commands.push(name);
			commandHandlers[name] = cmd;
		},
		registerFlag: vi.fn(() => {
			throw new Error("2.0 must not register flags");
		}),
		on: (event: string, handler: HookHandler) => {
			hooks[event] = handler;
		},
		events: {
			on: (channel: string, handler: (data: unknown) => void) => {
				channels[channel] = handler;
				return () => {
					delete channels[channel];
				};
			},
			emit: vi.fn(),
		},
	};
	return { fakePi, tools, definitions, commands, commandHandlers, hooks, channels };
}

async function readPermissionStatus(
	cwd: string,
	sessionManager?: { getSessionId(): string },
	host?: Host,
	projectTrusted?: boolean,
): Promise<string> {
	const { fakePi, commandHandlers } = makeFakePi();
	const activate = (await import("../../index")).createSandboxExtension;
	activate(fakePi as never, host === undefined ? {} : { host });
	const notify = vi.fn();
	await commandHandlers.permission.handler("", {
		ui: { notify },
		cwd,
		sessionManager,
		isProjectTrusted: () => projectTrusted === true,
	});
	return String(notify.mock.calls[0]?.[0]);
}

async function primeWin32Selection(runner: "windows-mxc" | "windows-acl"): Promise<void> {
	const backends = await import("../../src/backends");
	backends.resetRunnerCache();
	const mxc = {
		node: "C:\\node.exe",
		runner: "C:\\pkg\\mxc-runner.js",
		probe: "C:\\pkg\\mxc-probe.js",
	};
	const acl = { node: "C:\\node.exe", runner: "C:\\pkg\\acl-runner.js" };
	const selected = backends.selectRunner(5000, {
		platform: "win32",
		windowsMxcRung: runner === "windows-mxc" ? () => mxc : () => undefined,
		windowsMxcProbe: () => ({ usable: true, tier: "base-container", denyPaths: true }),
		windowsAclRung: () => acl,
	});
	expect(selected.runner).toBe(runner);
}

function parentCtx(sessionId: string, hasUI = true) {
	return { hasUI, sessionManager: { getSessionId: () => sessionId }, ui: { select: async () => "Allow once", input: async () => "because" } };
}

describe("extension activate", () => {
	it("registers the sandboxed bash/write/edit tools (plus win32-only powershell), the /permission command and the lifecycle hooks, no flags", async () => {
		const { fakePi, tools, commands, hooks, channels } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		expect(tools.sort()).toEqual(registeredToolNames());
		expect(commands).toEqual(registeredCommandNames());
		// T15 起多一个 resources_discover（技能平台门控）；扣款提醒起多 context_with_system / message_end；其余注册面不变。
		expect(Object.keys(hooks).sort()).toEqual(["context_with_system", "message_end", "resources_discover", "session_shutdown", "session_start"]);
		expect(Object.keys(channels).sort()).toEqual(["subagents:child:disposed", "subagents:child:session-created"]);
	});

	it("/permission override is shared across activates via the module singleton (C1)", async () => {
		// 背景事实：pi 对每个会话（含 subagent 子会话）重新调用扩展 factory——两次 activate
		// 模拟父/子两个会话；覆盖必须经模块级 processPermissionState 跨会话可见。
		const first = makeFakePi();
		const second = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(first.fakePi as never); // 会话 #1（父）
		activate(second.fakePi as never); // 会话 #2（子；factory 重新调用）

		// 会话 #1 设覆盖（用 danger-full-access：status 走 bypassed 分支，不触发真实 runner 探测）
		const notify1 = vi.fn();
		await first.commandHandlers.permission.handler("danger-full-access", { ui: { notify: notify1 } });
		expect(notify1).toHaveBeenCalledWith(expect.stringContaining("danger-full-access"), "info");

		// 会话 #2 的 status 必须看到该覆盖（无 cwd → describeStatus("") 回落 activate cwd）
		const notify2 = vi.fn();
		await second.commandHandlers.permission.handler("", { ui: { notify: notify2 } });
		const status = String(notify2.mock.calls[0]?.[0]);
		expect(status).toContain("danger-full-access");
		expect(status).toContain("/permission");
		expect(processPermissionState.override).toBe("danger-full-access");
	});

	it("corrupt global config: activate does not throw, falls back to defaults, still registers everything (I2)", async () => {
		// 违规配置（runnerCommand 无配对 signatures → validateSandboxConfig throw）写在隔离的全局配置里
		// （beforeEach 的 PI_CODING_AGENT_DIR 已把 getAgentDir() 指向临时目录）。
		writeSandboxSettings({ runnerCommand: ["myrunner"] });
		const { fakePi, tools, commands } = makeFakePi();
		const activate = (await import("../../index")).default;
		expect(() => activate(fakePi as never)).not.toThrow();
		expect(tools.sort()).toEqual(registeredToolNames());
		expect(commands).toEqual(registeredCommandNames());
		// 告警不直接写终端：先进缓冲，等 session_start 拿到 ctx 再发（spec 2026-11-18）
		expect(takeConfigWarnings().join(" ")).toMatch(/falling back to defaults/u);
	});

	it("status shows bypassed before custom runner when mode is danger-full-access (Ruling 19)", async () => {
		writeSandboxSettings({
			mode: "danger-full-access",
			runnerCommand: ["myrunner"],
			runnerFailureSignatures: ["myrunner: "],
		});
		const proj = mkdtempSync(join(tmpdir(), "proj-"));
		try {
			const { fakePi, commandHandlers } = makeFakePi();
			const activate = (await import("../../index")).default;
			activate(fakePi as never);
			const notify = vi.fn();
			await commandHandlers.permission.handler("", { ui: { notify }, cwd: proj });
			const text = notify.mock.calls[0][0] as string;
			expect(text).toContain("bypassed");
			expect(text).not.toContain("custom command");
		} finally {
			rmSync(proj, { recursive: true, force: true });
		}
	});

	it("/permission reports an enabled trusted project layer and read-only project dir", async () => {
		const project = join(dir, "trusted-project");
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { mode: "workspace-write" } } }),
		);
		writeSandboxSettings({
			mode: "read-only",
			runnerCommand: ["runner"],
			runnerFailureSignatures: ["runner: "],
		});

		const status = await readPermissionStatus(project, undefined, undefined, true);

		expect(status).toContain("sandbox mode: workspace-write (config default)");
		expect(status).toContain("project config: enabled");
		expect(status).toContain(`project dir: ${join(realpathSync.native(project), CONFIG_DIR_NAME)}`);
		expect(status).toContain("write/edit: denied");
		expect(status).toContain("shell: read-only in confined shell (custom)");
	});

	it("/permission reports an untrusted project layer as ignored", async () => {
		const project = join(dir, "untrusted-project");
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { mode: "danger-full-access" } } }),
		);

		const status = await readPermissionStatus(project, undefined, undefined, false);

		expect(status).toContain("project config: ignored (project is not trusted)");
		expect(status).toContain("sandbox mode: workspace-write (config default)");
	});

	it("/permission names windows-acl and does not claim shell protection for an ignored project layer", async () => {
		const project = join(dir, "windows-project");
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { mode: "danger-full-access" } } }),
		);
		await primeWin32Selection("windows-acl");

		const status = await readPermissionStatus(project, undefined, hostFor("win32"), true);

		expect(status).toContain(`project config: ignored (windows-acl cannot protect ${join(project, CONFIG_DIR_NAME)})`);
		expect(status).toContain("NOT enforced by confined shell (windows-acl)");
		expect(status).toContain("write/edit: denied");
	});

	it("/permission reports an MXC-selected trusted project layer as enabled", async () => {
		const project = join(dir, "windows-mxc-project");
		const extra = mkdtempSync(join(tmpdir(), "permission-mxc-extra-"));
		try {
			mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(
				join(project, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({
					extensionSettings: {
						"pi-sandbox": { mode: "workspace-write", extraWritableDirs: [extra] },
					},
				}),
			);
			await primeWin32Selection("windows-mxc");

			const status = await readPermissionStatus(project, undefined, hostFor("win32"), true);

			expect(status).toContain(`project config: enabled (${join(project, CONFIG_DIR_NAME, "settings.json")})`);
			expect(status).toContain("read-only in confined shell (windows-mxc)");
			expect(status).toContain(`extra writable: ${realpathSync.native(extra)}`);
			expect(status).not.toContain("file tools only");
			expect(status).not.toContain("ignored");
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});

	it("/permission 显示额外可写目录，非 workspace-write 时标注 inactive", async () => {
		const extra = mkdtempSync(join(tmpdir(), "permission-extra-"));
		try {
			writeSandboxSettings({ mode: "workspace-write", extraWritableDirs: [extra] });
			const { fakePi, commandHandlers } = makeFakePi();
			const activate = (await import("../../index")).default;
			activate(fakePi as never);
			const notify = vi.fn();
			await commandHandlers.permission.handler("", { ui: { notify } });
			let text = String(notify.mock.calls[0]?.[0]);
			expect(text).toContain(`extra writable: ${realpathSync.native(extra)}`);
			expect(text).not.toContain("(inactive");

			// describeStatus 每次现读 getSandboxConfig()：清缓存 + 改写配置即可切到 read-only。
			resetSandboxConfigCache();
			writeSandboxSettings({ mode: "read-only", extraWritableDirs: [extra] });
			await commandHandlers.permission.handler("", { ui: { notify } });
			text = String(notify.mock.calls[1]?.[0]);
			expect(text).toContain(`extra writable: ${realpathSync.native(extra)} (inactive: read-only)`);
		} finally { rmSync(extra, { recursive: true, force: true }); }
	});
});

describe("tool storage status", () => {
	let project: string;
	let home: string;
	let bin: string;
	beforeEach(() => {
		project = join(dir, "project");
		home = join(dir, "home");
		bin = join(dir, "bin");
		mkdirSync(project);
		mkdirSync(home);
		mkdirSync(bin);
		writeSandboxSettings({
			runnerCommand: ["runner"],
			runnerFailureSignatures: ["runner: "],
		});
	});

	it("reports auto with detected profile names without creating storage", async () => {
		writeFileSync(join(bin, "uv"), "");
		chmodSync(join(bin, "uv"), 0o755);
		vi.stubEnv("PATH", bin);
		const status = await readPermissionStatus(project);
		expect(status).toContain("tool storage: auto (uv)");
		expect(existsSync(join(home, ".cache", "uv"))).toBe(false);
		expect(existsSync(join(home, ".local", "share", "uv", "python"))).toBe(false);
	});

	it("reports none detected for an empty PATH", async () => {
		expect(await readPermissionStatus(project)).toContain("tool storage: auto (none detected)");
	});

	it("reports off without detecting or creating storage", async () => {
		writeSandboxSettings({
			toolStorage: false,
			runnerCommand: ["runner"],
			runnerFailureSignatures: ["runner: "],
		});
		writeFileSync(join(bin, "uv"), "");
		chmodSync(join(bin, "uv"), 0o755);
		vi.stubEnv("PATH", bin);
		const status = await readPermissionStatus(project);
		expect(status).toContain("tool storage: off");
		expect(status).not.toContain("auto (uv)");
		expect(existsSync(join(home, ".cache", "uv"))).toBe(false);
	});

	it("marks detected storage inactive outside workspace-write", async () => {
		writeSandboxSettings({
			mode: "read-only",
			runnerCommand: ["runner"],
			runnerFailureSignatures: ["runner: "],
		});
		expect(await readPermissionStatus(project)).toContain("tool storage: auto (none detected) (inactive: read-only)");
	});

	it("win32 without a custom runner: tool storage is reported as not granted and nothing is detected", async () => {
		writeSandboxSettings({ toolStorage: true });
		writeFileSync(join(bin, "uv"), "");
		chmodSync(join(bin, "uv"), 0o755);
		vi.stubEnv("PATH", bin);
		const { fakePi, commandHandlers } = makeFakePi();
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("win32") });
		const notify = vi.fn();
		await commandHandlers.permission.handler("", { ui: { notify }, cwd: project });
		expect(String(notify.mock.calls[0]?.[0])).toContain("tool storage: not granted on Windows (inactive: danger-full-access)");
		expect(String(notify.mock.calls[0]?.[0])).not.toContain("auto (uv)");
	});

	it.each(["windows-acl", "windows-mxc"] as const)(
		"win32 with %s selected: extra writable dirs carry no file-tools-only suffix",
		async (runner) => {
			const extra = mkdtempSync(join(tmpdir(), "permission-extra-"));
			try {
				writeSandboxSettings({ mode: "workspace-write", extraWritableDirs: [extra] });
				vi.resetModules();
				await primeWin32Selection(runner);
				const { fakePi, commandHandlers } = makeFakePi();
				(await import("../../index")).createSandboxExtension(fakePi as never, { host: hostFor("win32") });
				const notify = vi.fn();
				await commandHandlers.permission.handler("", { ui: { notify }, cwd: project });
				const text = String(notify.mock.calls[0]?.[0]);
				expect(text).toContain(`extra writable: ${realpathSync.native(extra)}`);
				expect(text).not.toContain("file tools only");
				expect(text).not.toContain("confined commands are denied");
				expect(text).toContain("tool storage: not granted on Windows");
				expect(text).not.toContain("(inactive");
			} finally {
				rmSync(extra, { recursive: true, force: true });
			}
		},
	);

	it("win32 with a custom runner keeps the auto line", async () => {
		vi.resetModules();
		writeSandboxSettings({
			toolStorage: true,
			runnerCommand: ["runner"],
			runnerFailureSignatures: ["runner: "],
		});
		writeFileSync(join(bin, "uv"), "");
		chmodSync(join(bin, "uv"), 0o755);
		vi.stubEnv("PATH", bin);
		// 只钉分支：自定义 runner 走 `auto (…)` 而不是 `not granted on Windows`。
		// 不断言 profile 名：内置工具存储的探测按运行中的宿主解析真实文件，注入的宿主只决定后端归属。
		const text = await readPermissionStatus(project, undefined, hostFor("win32"));
		expect(text).toContain("tool storage: auto (");
		expect(text).not.toContain("tool storage: not granted on Windows");
	});
});

describe("escalation approval forwarding wiring (spec 2026-09-30 §4.5)", () => {
	it("session_start 注册父审批通道，session_shutdown 注销（Review Focus #4）", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		const broker = getEscalationBroker();
		broker.linkChild("child-1", "parent-1");
		expect(broker.resolveChannel("child-1")).toBeNull(); // 还没 session_start
		hooks.session_start?.({ type: "session_start" }, parentCtx("parent-1"));
		expect(broker.resolveChannel("child-1")).not.toBeNull();
		hooks.session_shutdown?.({ type: "session_shutdown" }, parentCtx("parent-1"));
		expect(broker.resolveChannel("child-1")).toBeNull(); // 父通道已注销，子会话回到 fail-closed
	});

	it("hasUI=false 的会话不注册为审批终点（正对照：守卫被删则本判例变红）", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		const broker = getEscalationBroker();
		broker.linkChild("child-1", "headless-parent");
		const ctx = {
			hasUI: false,
			sessionManager: { getSessionId: () => "headless-parent" },
			ui: { select: async () => "Allow once" },
		};
		hooks.session_start?.({ type: "session_start" }, ctx);
		expect(broker.resolveChannel("child-1")).toBeNull();
		// 正对照：若注册时无视 hasUI，现查会让通道在它翻真后浮现 → 本断言变红
		ctx.hasUI = true;
		expect(broker.resolveChannel("child-1")).toBeNull();
	});

	it("注册后父会话失去 UI → 通道立即失效（hasUI 现查而非快照）", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		const ctx = { hasUI: true, sessionManager: { getSessionId: () => "p" }, ui: { select: async () => "Allow once" } };
		hooks.session_start?.({ type: "session_start" }, ctx);
		getEscalationBroker().linkChild("c", "p");
		expect(getEscalationBroker().resolveChannel("c")).not.toBeNull();
		ctx.hasUI = false; // 例如 reload / 会话替换后失去对话框能力
		expect(getEscalationBroker().resolveChannel("c")).toBeNull();
	});

	it("子会话生命周期事件建立/解除 link；载荷缺字段不得抛错", async () => {
		const { fakePi, hooks, channels } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		hooks.session_start?.({ type: "session_start" }, parentCtx("p"));
		const broker = getEscalationBroker();
		channels["subagents:child:session-created"]?.({ sessionId: "c1", parentSessionId: "p" });
		expect(broker.resolveChannel("c1")).not.toBeNull();
		channels["subagents:child:disposed"]?.({ sessionId: "c1" });
		expect(broker.resolveChannel("c1")).toBeNull();
		// 上游契约漂移（缺字段 / 类型错）→ 不 link、不抛错，子会话保持 fail-closed
		expect(() => channels["subagents:child:session-created"]?.({})).not.toThrow();
		expect(() => channels["subagents:child:session-created"]?.({ sessionId: 42, parentSessionId: "p" })).not.toThrow();
		// 非对象载荷（第三方生产者 emit null / 数组）同样不得抛错，也不得建立 link
		expect(() => channels["subagents:child:session-created"]?.(null)).not.toThrow();
		expect(() => channels["subagents:child:session-created"]?.([{ sessionId: "c9", parentSessionId: "p" }])).not.toThrow();
		expect(() => channels["subagents:child:disposed"]?.(null)).not.toThrow();
		expect(broker.resolveChannel("c9")).toBeNull();
		// 数字载荷被共享 guard 拦下：既没建立 link，也没污染后续合法 link（正对照）
		channels["subagents:child:session-created"]?.({ sessionId: "c2", parentSessionId: "p" });
		expect(broker.resolveChannel("c2")).not.toBeNull();
		expect(broker.resolveChannel("42")).toBeNull();
	});

	it("注册的父通道把 opts 透传给 ctx.ui.select", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		const select = vi.fn(async () => "Allow once");
		const ctx = { hasUI: true, sessionManager: { getSessionId: () => "p" }, ui: { select } };
		hooks.session_start?.({ type: "session_start" }, ctx);
		const channel = getEscalationBroker().resolveChannel("c");
		expect(channel).toBeNull(); // 还没 link
		getEscalationBroker().linkChild("c", "p");
		const resolved = getEscalationBroker().resolveChannel("c");
		expect(resolved).not.toBeNull();
		const ac = new AbortController();
		await resolved?.select("T", ["Allow once", "Deny"], { signal: ac.signal });
		expect(select).toHaveBeenCalledWith("T", ["Allow once", "Deny"], { signal: ac.signal });
	});

	it("注册的父通道把 opts 透传给 ctx.ui.input（Deny 理由两步式的第二步）", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		const input = vi.fn(async () => "because");
		const ctx = { hasUI: true, sessionManager: { getSessionId: () => "p" }, ui: { select: async () => "Allow once", input } };
		hooks.session_start?.({ type: "session_start" }, ctx);
		getEscalationBroker().linkChild("c", "p");
		const resolved = getEscalationBroker().resolveChannel("c");
		expect(resolved).not.toBeNull();
		const ac = new AbortController();
		await resolved?.input?.("Why deny?", "optional", { signal: ac.signal });
		expect(input).toHaveBeenCalledWith("Why deny?", "optional", { signal: ac.signal });
	});

	it("异常 ctx 无 input → broker 跳过理由追问（Deny 照常结算，不抛错）", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		// 1.5.x 的 ctx.ui.input 是必填成员，所以通道的 input 总是被注册；但注册方是跨会话抽象，
		// 异常 ctx 仍可能拿不到它。缺失时取用会抛 TypeError——broker 必须包住，跳过理由追问、
		// 保住 Deny 语义（不得退化成“取消”）。
		const ctx = { hasUI: true, sessionManager: { getSessionId: () => "p" }, ui: { select: async () => "Deny" } };
		hooks.session_start?.({ type: "session_start" }, ctx);
		getEscalationBroker().linkChild("c", "p");
		const resolved = getEscalationBroker().resolveChannel("c");
		expect(resolved).not.toBeNull();
		if (resolved === null) throw new Error("channel must resolve");
		await expect(getEscalationBroker().request(resolved, "T", ["Allow once", "Deny"], undefined, { title: "Why deny?", placeholder: "optional" }))
			.resolves.toEqual({ choice: "Deny" });
	});

	it("ctx 失效（hasUI 取值器抛错）→ 通道失效并 fail-closed，不冒泡宿主报错", async () => {
		const { fakePi, hooks } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		let stale = false;
		const ctx = {
			get hasUI() {
				if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
				return true;
			},
			sessionManager: { getSessionId: () => "p" },
			ui: { select: async () => "Allow once" },
		};
		hooks.session_start?.({ type: "session_start" }, ctx);
		getEscalationBroker().linkChild("c", "p");
		expect(getEscalationBroker().resolveChannel("c")).not.toBeNull();
		stale = true; // 模拟会话替换 / reload 后宿主 assertActive() 抛错
		expect(getEscalationBroker().resolveChannel("c")).toBeNull();
	});

	it("session_shutdown 退订两个事件通道（宿主 reload 复用同一 bus，不退订会累积监听器）", async () => {
		const { fakePi, hooks, channels } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		expect(Object.keys(channels)).toHaveLength(2);
		hooks.session_shutdown?.({ type: "session_shutdown" }, parentCtx("p"));
		expect(Object.keys(channels)).toEqual([]);
	});
});

/** T15：技能平台门控（Ruling 9）与 /permission 的 PowerShell 状态行（Ruling 8）。 */
describe("T15: 平台门控与 PowerShell 状态行（Ruling 8/9）", () => {
	/** 带 getActiveTools 的假 pi；传函数可模拟取值抛错（陈旧 ctx）。 */
	function makeFakePiWithActiveTools(active: string[] | (() => string[])) {
		const made = makeFakePi();
		(made.fakePi as unknown as { getActiveTools: () => string[] }).getActiveTools =
			typeof active === "function" ? active : () => active;
		return made;
	}

	it("contributes the ACL skill path only on win32", async () => {
		const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
		const fakePi = { on: (name: string, handler: never) => { (handlers[name] ??= []).push(handler); return () => {}; }, registerTool: () => {}, registerCommand: () => {}, events: { on: () => () => {} } };
		(await import("../../index")).createSandboxExtension(fakePi as never, { host: hostFor("win32") });
		const discovery = handlers.resources_discover?.[0];
		expect(discovery).toBeDefined();
		await expect(Promise.resolve(discovery?.({ type: "resources_discover", cwd: process.cwd(), reason: "startup" }, {}))).resolves.toEqual({
			skillPaths: skillPathsFor("win32"),
		});
		// 技能目录在装配时按宿主确定：按 linux 宿主再次装配后，新注册的发现处理器不追加任何技能目录。
		(await import("../../index")).createSandboxExtension(fakePi as never, { host: hostFor("linux") });
		const linuxDiscovery = handlers.resources_discover?.at(-1);
		await expect(Promise.resolve(linuxDiscovery?.({ type: "resources_discover", cwd: process.cwd(), reason: "reload" }, {}))).resolves.toEqual({ skillPaths: [] });
	});

	it("an injected host reaches the tool wiring: win32 hides bash and registers powershell, linux does neither", async () => {
		// 注入的宿主必须贯穿到 createSandboxTools，否则 /permission 报告的平台与实际装配的工具面不一致。
		const windows = makeFakePi();
		(await import("../../index")).createSandboxExtension(windows.fakePi as never, { host: hostFor("win32") });
		expect((windows.definitions.bash as { exposure?: string }).exposure).toBe("hidden");
		expect(windows.tools).toContain("powershell");
		const linux = makeFakePi();
		(await import("../../index")).createSandboxExtension(linux.fakePi as never, { host: hostFor("linux") });
		expect(Object.prototype.hasOwnProperty.call(linux.definitions.bash, "exposure")).toBe(false);
		expect(linux.tools).not.toContain("powershell");
	});

	it("registers the powershell tool only when createSandboxTools provides one", async () => {
		// 这里 mock 掉 ../src/tools 的返回值，只钉 index.ts 的 `!== undefined` 门控本身，
		// 不把 win32 builder 与平台装配耦合进这个注册门控用例。
		// （缺省分支由本文件首个用例的 tools 精确集合覆盖：undefined 必须跳过注册而不是注册 undefined。）
		vi.doMock("../../src/tools", () => ({
			createSandboxTools: () => ({
				bash: { name: "bash" },
				write: { name: "write" },
				edit: { name: "edit" },
				powershell: { name: "powershell" },
			}),
		}));
		vi.resetModules();
		try {
			const { fakePi, tools } = makeFakePi();
			const activate = (await import("../../index")).default;
			activate(fakePi as never);
			expect(tools.sort()).toEqual(["bash", "edit", "powershell", "write"]);
		} finally {
			vi.doUnmock("../../src/tools");
			vi.resetModules();
		}
	});

	it("/permission 状态行在 win32 且 pwsh 未激活时标注 not activated（Ruling 8）", async () => {
		const { fakePi, commandHandlers } = makeFakePiWithActiveTools(["bash"]);
		// T15 修订：override 必须设在 resetModules 后重取的单例上（bypassed 分支：不触发 runner 探测）
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("win32") });
		const notify = vi.fn();
					await commandHandlers.permission.handler("", { ui: { notify } });
		expect(notify).toHaveBeenCalledTimes(1);
		const text = String(notify.mock.calls[0]?.[0]);
		expect(text).toContain("sandbox mode: danger-full-access (/permission override)"); // 隔离生效：status 确实读到本用例设的 override
		expect(text).toContain("shell: powershell only (not activated)");
	});

	it("/permission 状态行在 win32 且 pwsh 已激活时只注明 shell 方言", async () => {
		const { fakePi, commandHandlers } = makeFakePiWithActiveTools(["bash", "powershell"]);
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("win32") });
		const notify = vi.fn();
					await commandHandlers.permission.handler("", { ui: { notify } });
		expect(notify).toHaveBeenCalledTimes(1);
		const text = String(notify.mock.calls[0]?.[0]);
		expect(text).toContain("sandbox mode: danger-full-access (/permission override)");
		expect(text).toContain("shell: powershell only");
		expect(text).not.toContain("not activated");
	});

	it("/permission 状态行在非 win32 上不含 PowerShell 行", async () => {
		const { fakePi, commandHandlers } = makeFakePiWithActiveTools(["bash"]);
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("linux") });
		const notify = vi.fn();
		// 平台门控：本用例断言的是**非 win32** 行为，必须钉住 platform，否则在 Windows 宿主上
		// process.platform 会把它切到 win32 分支（状态行会带上 PowerShell 行）而假性失败。
					await commandHandlers.permission.handler("", { ui: { notify } });
		expect(notify).toHaveBeenCalledTimes(1);
		const text = String(notify.mock.calls[0]?.[0]);
		expect(text).toContain("sandbox mode: danger-full-access (/permission override)");
		expect(text).not.toContain("shell: powershell");
	});

	it("/permission 状态行在 win32 且无法判断激活状态时标注 activation unknown（T15 修订）", async () => {
		// 取值失败（陈旧 ctx）时无法判断激活状态，裸 "shell: powershell only" 会被读成“已启用”，
		// 必须显式标注未知态。
		const { fakePi, commandHandlers } = makeFakePi(); // 无 getActiveTools：读取失败，归入统一未知态
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("win32") });
		const notify = vi.fn();
					await commandHandlers.permission.handler("", { ui: { notify } });
		expect(notify).toHaveBeenCalledTimes(1);
		const text = String(notify.mock.calls[0]?.[0]);
		expect(text).toContain("sandbox mode: danger-full-access (/permission override)");
		expect(text).toContain("shell: powershell only (activation unknown)");
		expect(text).not.toContain("(not activated)");
	});

	it("registers /sandbox-release only on win32", async () => {
		const made: [string, string[]][] = [];
		for (const platform of ["win32", "linux"] as const) {
			vi.resetModules();
			const fake = makeFakePi();
			(await import("../../index")).createSandboxExtension(fake.fakePi as never, { host: hostFor(platform) });
			made.push([platform, fake.commands]);
		}
		expect(made).toEqual([
			["win32", ["permission", "sandbox-release"]],
			["linux", ["permission"]],
		]);
	});

	it("陈旧 ctx：getActiveTools 抛错 → /permission 不抛且状态行标注 activation unknown", async () => {
		const { fakePi, commandHandlers } = makeFakePiWithActiveTools(() => {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		});
		const activate = await importIndexWithDangerFullAccessOverride();
		activate(fakePi as never, { host: hostFor("win32") });
		const notify = vi.fn();
					await expect(commandHandlers.permission.handler("", { ui: { notify } })).resolves.toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(1);
		const text = String(notify.mock.calls[0]?.[0]);
		expect(text).toContain("shell: powershell only (activation unknown)");
	});
});

/**
 * 配置告警的落点（spec 2026-11-18）：配置在 factory 顶部读取，那时没有 ctx——直接 console.warn
 * 会被 TUI 覆盖。这里钉住三条出口规则：有 UI → ctx.ui.notify(warning)；父会话是 TUI 的子会话
 * → 不打印、留缓冲；本进程从未出现 UI（print/json）→ stderr。
 */
describe("配置告警的出口（spec 2026-11-18）", () => {
	/**
	 * 这里必须用「当前模块 registry 里」的实例：上文 T15 用例的 vi.resetModules() 让文件顶部的
	 * 静态导入与 `await import` 出来的新图脱钩，而告警缓冲本身就是模块级状态。取法固定为
	 * 「先 import 扩展，再 import 依赖」——两者落在同一个新图里。
	 */
	async function freshExtension() {
		const index = await import("../../index");
		const config = await import("../../src/config");
		const warningsApi = await import("../../src/config-warnings");
		config.resetSandboxConfigCache();
		warningsApi.resetConfigWarningStateForTests();
		return { activate: index.default, config, warningsApi };
	}

	/** 写一条会触发告警的 extraWritableDirs（目录不存在 → 逐条告警）。 */
	function writeMissingWritable() {
		patchSandboxSettings({ extraWritableDirs: [join(dir, "not-there")] });
	}

	it("session_start（有 UI）补发缓冲的告警到对话区，且不写终端", async () => {
		const { activate, warningsApi } = await freshExtension();
		const { fakePi, hooks } = makeFakePi();
		writeMissingWritable();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			activate(fakePi as never); // factory 顶部加载配置：告警只能入缓冲
			expect(warningsApi.takeConfigWarnings()).toHaveLength(1); // 确实缓冲了一条
			expect(stderr).not.toHaveBeenCalled(); // 加载期一个字都没写到终端

			writeMissingWritable(); // 补回一条缓冲（takeConfigWarnings 是取走语义）
			(await import("../../src/config")).resetSandboxConfigCache();
			activate(fakePi as never);

			const notify = vi.fn();
			hooks.session_start?.({ type: "session_start" }, { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "p" }, ui: { notify } });
			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("not an existing directory"), "warning");
			expect(warningsApi.processHasUI()).toBe(true);
		} finally {
			stderr.mockRestore();
		}
	});

	it("出口装好后新告警直发（不再等下一个 session_start）", async () => {
		const { activate, config, warningsApi } = await freshExtension();
		const { fakePi, hooks } = makeFakePi();
		activate(fakePi as never);
		const notify = vi.fn();
		hooks.session_start?.({ type: "session_start" }, { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "p" }, ui: { notify } });

		// /reload 会 re-import 整个扩展并重读配置：本用例用「清缓存 + 重载」模拟同一实例内的重读
		writeMissingWritable();
		config.resetSandboxConfigCache();
		config.getSandboxConfig();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("not an existing directory"), "warning");
		expect(warningsApi.takeConfigWarnings()).toEqual([]);
	});

	it("父会话是 TUI 的子会话（hasUI=false，mode=print）不往 stderr 打印：会覆盖父会话界面", async () => {
		const { activate, config, warningsApi } = await freshExtension();
		const { fakePi, hooks } = makeFakePi();
		activate(fakePi as never);
		// 父会话先建好 UI 出口：进程级 UI 标志置真
		hooks.session_start?.({ type: "session_start" }, { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "p" }, ui: { notify: vi.fn() } });
		// 子会话 cwd 与父不同 → 宿主清扩展缓存、重新 import 整个扩展 → 新模块实例没有出口，
		// 配置重读的告警只能入缓冲。这里用「摘除出口 + 清配置缓存」模拟这个新实例。
		warningsApi.setConfigWarningSink(null);
		writeMissingWritable();
		config.resetSandboxConfigCache();
		config.getSandboxConfig();

		const rawWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			hooks.session_start?.({ type: "session_start" }, { hasUI: false, mode: "print", sessionManager: { getSessionId: () => "c" }, ui: {} });
			expect(rawWarn).not.toHaveBeenCalled();
			expect(warningsApi.takeConfigWarnings()).toHaveLength(1); // 告警留在缓冲里，等下一个有 UI 的会话
		} finally {
			rawWarn.mockRestore();
		}
	});

	it("本进程从未出现过 UI（pi -p / JSON 模式）才退回 stderr", async () => {
		const { activate, config, warningsApi } = await freshExtension();
		const { fakePi, hooks } = makeFakePi();
		activate(fakePi as never);
		writeMissingWritable();
		config.resetSandboxConfigCache();
		config.getSandboxConfig();

		const rawWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			hooks.session_start?.({ type: "session_start" }, { hasUI: false, mode: "print", sessionManager: { getSessionId: () => "c" }, ui: {} });
			expect(rawWarn).toHaveBeenCalledTimes(1);
			expect(String(rawWarn.mock.calls[0]?.[0])).toMatch(/not an existing directory/u);
			expect(warningsApi.takeConfigWarnings()).toEqual([]); // 已消费，不会重复打印
			expect(warningsApi.processHasUI()).toBe(false);
		} finally {
			rawWarn.mockRestore();
		}
	});

	it("ctx.ui.notify 抛错（陈旧 ctx）不影响 session_start，告警退回缓冲", async () => {
		const { activate, warningsApi } = await freshExtension();
		writeMissingWritable();
		const { fakePi, hooks } = makeFakePi();
		activate(fakePi as never);
		const notify = vi.fn(() => {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		});
		const ctx = { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "p" }, ui: { notify } };
		expect(() => hooks.session_start?.({ type: "session_start" }, ctx)).not.toThrow();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(warningsApi.takeConfigWarnings()).toHaveLength(1);
	});
});

describe("父通道 approval deadline 按父会话 ctx.mode 判定（issue #253）", () => {
	/** 子会话 ctx：hasUI=false，审批必须经 broker 转发到父通道。 */
	function childCtx(sessionId: string, mode: string) {
		return {
			hasUI: false,
			mode,
			sessionManager: { getSessionId: () => sessionId },
			ui: {
				select: async () => {
					throw new Error("child session must not prompt locally");
				},
			},
		} as never;
	}

	/** resolveCall 只需配置/权限/平台：本用例只关心审批通道，不执行任何工具（SessionTemp 因此是空桩）。 */
	function deps() {
		return {
			cwd: dir,
			platform: "linux" as const,
			getConfig: () => DEFAULT_SANDBOX_CONFIG,
			permission: createPermissionState(),
			sessionTemp: { path: () => "/unused", ensure: () => "/unused", dispose: () => {} },
		};
	}

	function track<T>(promise: Promise<T>) {
		const state: { done: boolean; value: T | undefined; error: Error | undefined } = { done: false, value: undefined, error: undefined };
		const tracked = promise.then(
			(value) => {
				state.done = true;
				state.value = value;
				return value;
			},
			(error: Error) => {
				state.done = true;
				state.error = error;
				throw error;
			},
		);
		tracked.catch(() => {});
		return { state, tracked };
	}

	it("父会话是 rpc（子会话 tui）→ 按父 mode 武装 deadline，到点 cancelled", async () => {
		vi.useFakeTimers();
		try {
			const { fakePi, hooks, channels } = makeFakePi();
			const activate = (await import("../../index")).default;
			activate(fakePi as never);
			// 父 ctx 的 mode 是唯一判据：删掉 index.ts 的 mode 接线，父 mode 变 undefined → 本用例仍会到点，
			// 但反向用例（父 tui）会开始自动到期，那一侧负责咬住接线是否真的存在。
			const select = vi.fn(() => new Promise<string | undefined>(() => {}));
			hooks.session_start?.({ type: "session_start" }, {
				hasUI: true,
				mode: "rpc",
				sessionManager: { getSessionId: () => "p-rpc" },
				ui: { select },
			});
			channels["subagents:child:session-created"]?.({ sessionId: "c-tui", parentSessionId: "p-rpc" });
			getDenialLedger().record("c-tui", "command");
			const { state } = track(resolveCall(
				{ sandbox_permissions: "danger-full-access", justification: "j" },
				childCtx("c-tui", "tui"), deps(), "command", () => "x",
			));
			expect(select).toHaveBeenCalledTimes(1);
			expect(select.mock.calls[0][2]?.timeout).toBe(NON_TUI_APPROVAL_DEADLINE_MS);

			await vi.advanceTimersByTimeAsync(NON_TUI_APPROVAL_DEADLINE_MS - 1);
			expect(state.done).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(state.done).toBe(true);
			expect(state.error?.message).toMatch(/cancelled — nothing was executed/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("父会话是 tui（子会话 rpc）→ 不设默认上限，人工回答后正常批准", async () => {
		vi.useFakeTimers();
		const { fakePi, hooks, channels } = makeFakePi();
		const activate = (await import("../../index")).default;
		activate(fakePi as never);
		let release: ((value: string | undefined) => void) | undefined;
		const select = vi.fn((_title: string) => new Promise<string | undefined>((resolve) => {
			release = resolve;
		}));
		hooks.session_start?.({ type: "session_start" }, {
			hasUI: true,
			mode: "tui",
			sessionManager: { getSessionId: () => "p-tui" },
			ui: { select },
		});
		channels["subagents:child:session-created"]?.({ sessionId: "c-rpc", parentSessionId: "p-tui" });
		getDenialLedger().record("c-rpc", "command");
		const { state, tracked } = track(resolveCall(
			{ sandbox_permissions: "danger-full-access", justification: "j" },
			childCtx("c-rpc", "rpc"), deps(), "command", () => "x",
		));
		expect(select.mock.calls[0][2]?.timeout).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);

		await vi.advanceTimersByTimeAsync(NON_TUI_APPROVAL_DEADLINE_MS * 4);
		expect(state.done).toBe(false);

		vi.useRealTimers();
		if (release === undefined) throw new Error("TUI approval must be pending");
		release("Allow once");
		await expect(tracked).resolves.toEqual({ mode: "danger-full-access", escalated: true, rateLimitedEscalation: false });
	});
});

describe("主动轨扣款提醒（context_with_system 注入，spec 2026-12-02）", () => {
	type ToolDefinitionLike = { execute: (...args: unknown[]) => Promise<unknown> };
	type Injected = { messages: unknown[] };
	type InjectHook = (
		event: { type: "context_with_system"; messages: unknown[] },
		ctx: unknown,
	) => Promise<Injected | undefined>;

	const systemPrompt = { role: "system", content: "You are pi.", timestamp: 0 };
	/** 工具中途加入会话时宿主插入的 system 更新：提醒不得让它被改写或挪位。 */
	const toolUpdate = { role: "system", content: "", toolsAdded: [{ name: "lsp" }], timestamp: 3 };

	/** 一笔无前置拒绝的主动提权写请求，落点在测试临时目录内（workspace-write 下本就放行）。 */
	const proactiveWrite = (name: string) => ({
		path: join(dir, name),
		content: "ok",
		sandbox_permissions: "danger-full-access",
		justification: "preemptive",
	});

	function toolCtxFor(sessionId: string, choice: string | undefined = "Allow once") {
		return {
			hasUI: true,
			mode: "tui",
			cwd: dir,
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(dir, `${sessionId}.jsonl`) },
			ui: { select: vi.fn(async () => choice), input: vi.fn(async () => undefined) },
		};
	}

	const assistant = (stopReason: string) => ({ role: "assistant", content: [], stopReason, timestamp: 1 });
	const user = () => ({ role: "user", content: "hi", timestamp: 0.5 });
	const toolResult = () => ({
		role: "toolResult",
		content: [{ type: "text", text: "ok" }],
		toolCallId: "c-1",
		toolName: "write",
		isError: false,
		timestamp: 2,
	});
	/** 一次工具回合之后、下一次 provider 请求之前的完整会话（含中途的 system 更新）。 */
	const transcript = () => [systemPrompt, user(), toolUpdate, assistant("toolUse"), toolResult()];

	async function activate() {
		const made = makeFakePi();
		(await import("../../index")).default(made.fakePi as never);
		const inject = (messages: unknown[] = transcript()) =>
			(made.hooks.context_with_system as unknown as InjectHook)({ type: "context_with_system", messages }, undefined);
		/** 注入后的列表比原会话多几条；未注入时为 undefined。 */
		const appendedCount = async (messages?: unknown[]) => {
			const out = await inject(messages);
			return out === undefined ? undefined : out.messages.length - (messages ?? transcript()).length;
		};
		const endMessage = (message: unknown) => made.hooks.message_end({ type: "message_end", message }, undefined);
		return { ...made, write: made.definitions.write as ToolDefinitionLike, inject, appendedCount, endMessage };
	}

	it("未扣款：不返回消息", async () => {
		expect(await (await activate()).appendedCount()).toBeUndefined();
	});

	it("扣款后：下一次请求在末尾追加一条 user 提醒，含中途 system 更新在内的原有消息原样保留", async () => {
		const session = await activate();
		await session.write.execute("c-1", proactiveWrite("reminder-a.txt"), undefined, undefined, toolCtxFor("s-reminder"));
		const messages = transcript();
		const out = await session.inject(messages);
		expect(out?.messages).toHaveLength(messages.length + 1);
		// 中途的 system 更新仍在第 3 个位置：没有被折叠进头部 system 消息，前缀缓存不受影响。
		expect(out?.messages.slice(0, messages.length)).toEqual(messages);
		const note = out?.messages[out.messages.length - 1] as { role: string; content: { text: string }[] };
		expect(note.role).toBe("user");
		expect(note.content).toHaveLength(1);
		expect(note.content[0].text).toContain("spent one token from the process-wide proactive-approval budget");
	});

	it("同一回合并发两笔扣款合并成一条提醒", async () => {
		const session = await activate();
		const ctx = toolCtxFor("s-merge");
		await Promise.all([
			session.write.execute("c-1", proactiveWrite("reminder-b1.txt"), undefined, undefined, ctx),
			session.write.execute("c-2", proactiveWrite("reminder-b2.txt"), undefined, undefined, ctx),
		]);
		expect(await session.appendedCount()).toBe(1);
	});

	it("注入之后请求报错或被中断：assistant 消息没正常完成、或完成的不是 assistant 消息，提醒都不丢", async () => {
		const session = await activate();
		await session.write.execute("c-1", proactiveWrite("reminder-d.txt"), undefined, undefined, toolCtxFor("s-settle"));
		expect(await session.appendedCount()).toBe(1); // 带提醒的那次请求
		await session.endMessage(assistant("error")); // provider 报错：这次响应作废
		expect(await session.appendedCount()).toBe(1); // 重试的请求仍带着
		await session.endMessage(assistant("aborted")); // 用户中断
		expect(await session.appendedCount()).toBe(1);
		await session.endMessage(user()); // 不是 assistant 消息
		expect(await session.appendedCount()).toBe(1);
	});

	it.each(["stop", "length"])("assistant 消息以 %s 正常完成后清除", async (stopReason) => {
		const session = await activate();
		await session.write.execute("c-1", proactiveWrite(`reminder-done-${stopReason}.txt`), undefined, undefined, toolCtxFor("s-done"));
		await session.endMessage(assistant(stopReason));
		expect(await session.appendedCount()).toBeUndefined();
	});

	it("Deny 的主动请求同样提醒", async () => {
		const session = await activate();
		await expect(session.write.execute("c-1", proactiveWrite("reminder-e.txt"), undefined, undefined, toolCtxFor("s-deny", "Deny")))
			.rejects.toThrow(/the user rejected escalating/);
		expect(await session.appendedCount()).toBe(1);
	});

	it("会话隔离：任一会话的扣款只提醒它自己", async () => {
		const parent = await activate();
		const child = await activate();
		await child.write.execute("c-1", proactiveWrite("reminder-f1.txt"), undefined, undefined, toolCtxFor("s-child"));
		expect(await parent.appendedCount()).toBeUndefined();
		expect(await child.appendedCount()).toBe(1);
		await parent.write.execute("c-2", proactiveWrite("reminder-f2.txt"), undefined, undefined, toolCtxFor("s-parent"));
		expect(await parent.appendedCount()).toBe(1);
		await child.endMessage(assistant("stop")); // 子会话自己的提醒已正常完成
		expect(await child.appendedCount()).toBeUndefined();
	});

	it("空会话：提醒是唯一一条消息", async () => {
		const session = await activate();
		await session.write.execute("c-1", proactiveWrite("reminder-g.txt"), undefined, undefined, toolCtxFor("s-empty"));
		const out = await session.inject([]);
		expect(out?.messages).toHaveLength(1);
		expect((out?.messages[0] as { role: string }).role).toBe("user");
	});
});

// spec 2026-12-02 §6/§7：会话 temp 根按需创建、session_shutdown（非 reload）删除、/permission 显示其路径。
describe("session temp lifecycle", () => {
	const sessionId = "01a23702-55dd-7692-bf4e-2d6b54c37213";
	const sessionTempRoot = () =>
		join(dir, "tmp", process.platform === "win32" ? "pi-sandbox" : `pi-sandbox-${process.getuid?.() ?? "user"}`, sessionId);
	const toolCtx = () =>
		({
			hasUI: false,
			cwd: dir,
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(dir, "session.jsonl") },
			ui: { select: vi.fn(async () => undefined), input: vi.fn(async () => undefined), notify: vi.fn() },
		}) as never;

	it("/permission names the session temp dir and says it is created on first use — without creating it", async () => {
		const status = await readPermissionStatus(dir, { getSessionId: () => sessionId });
		expect(status).toContain(`\nworkspace: `);
		expect(status).toContain(`\ntemp: ${sessionTempRoot()} (created on first use)\n`);
		expect(readdirSync(join(dir, "tmp"))).toEqual([]); // 查询不创建基目录
	});

	it("the first model-issued call creates it and /permission then shows the plain path", async () => {
		const { fakePi, definitions } = makeFakePi();
		(await import("../../index")).default(fakePi as never);
		await definitions.write.execute("w-session-1", { path: join(sessionTempRoot(), "notes.txt"), content: "x" }, undefined, undefined, toolCtx());
		expect(readFileSync(join(sessionTempRoot(), "notes.txt"), "utf-8")).toBe("x");
		const status = await readPermissionStatus(dir, { getSessionId: () => sessionId });
		expect(status).toContain(`\ntemp: ${sessionTempRoot()}\n`);
	});

	it("session_shutdown keeps it on reload and removes it otherwise", async () => {
		const { fakePi, hooks, definitions } = makeFakePi();
		(await import("../../index")).default(fakePi as never);
		await definitions.write.execute("w-session-2", { path: join(sessionTempRoot(), "a.txt"), content: "x" }, undefined, undefined, toolCtx());
		hooks.session_shutdown?.({ type: "session_shutdown", reason: "reload" }, {} as never);
		expect(existsSync(join(sessionTempRoot(), "a.txt"))).toBe(true);
		hooks.session_shutdown?.({ type: "session_shutdown", reason: "new" }, {} as never);
		expect(existsSync(sessionTempRoot())).toBe(false);
	});
});
