import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandboxMxcExtension } from "../../index";
import { resetSandboxConfigCache } from "../../src/config";
import {
	processHasUI,
	resetConfigWarningStateForTests,
	takeConfigWarnings,
} from "../../src/config-warnings";
import { resetDenialLedgerForTests } from "../../src/denial-ledger";
import { getEscalationBroker, resetEscalationBrokerForTests } from "../../src/escalation-broker";
import { hostFor } from "../../src/host";
import { processPermissionState } from "../../src/permission";
import { resetProactiveEscalationLimiterForTests } from "../../src/proactive-escalation-limiter";
import { createSessionTemp } from "../../src/session-temp";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";

let dir: string;

function makeFakePi() {
	const tools: string[] = [];
	const definitions: Record<string, any> = {};
	const commands: string[] = [];
	const commandHandlers: Record<string, any> = {};
	const hooks: Record<string, (event: any, ctx: any) => any> = {};
	const channels: Record<string, (data: unknown) => void> = {};
	const fakePi = {
		registerTool: (tool: any) => {
			tools.push(tool.name);
			definitions[tool.name] = tool;
		},
		registerCommand: (name: string, command: any) => {
			commands.push(name);
			commandHandlers[name] = command;
		},
		registerFlag: vi.fn(() => {
			throw new Error("no flags expected");
		}),
		getActiveTools: () => ["bash", "edit", "write", "powershell"],
		on: (event: string, handler: (event: any, ctx: any) => any) => {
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

function parentCtx(sessionId = "parent-1", choice = "Allow once") {
	return {
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionId: () => sessionId },
		ui: { select: vi.fn(async () => choice), input: vi.fn(async () => undefined), notify: vi.fn() },
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-index-"));
	mkdirSync(join(dir, "agent"), { recursive: true });
	mkdirSync(join(dir, "tmp"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
	vi.stubEnv("PATH", "");
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, join(dir, "tmp"));
});

afterEach(() => {
	processPermissionState.override = null;
	resetEscalationBrokerForTests();
	resetDenialLedgerForTests();
	resetProactiveEscalationLimiterForTests();
	resetSandboxConfigCache();
	resetConfigWarningStateForTests();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

describe("complete extension registration", () => {
	it("registers tools, /permission and lifecycle without ACL resources or terminal widgets", () => {
		const windows = makeFakePi();
		createSandboxMxcExtension(windows.fakePi as never, { host: hostFor("win32") });
		expect(windows.tools.sort()).toEqual(["bash", "edit", "powershell", "write"]);
		expect(windows.definitions.bash.exposure).toBe("hidden");
		expect(windows.commands).toEqual(["permission"]);
		expect(Object.keys(windows.hooks).sort()).toEqual([
			"context_with_system",
			"message_end",
			"session_shutdown",
			"session_start",
		]);
		expect(Object.keys(windows.channels).sort()).toEqual([
			"subagents:child:disposed",
			"subagents:child:session-created",
		]);

		const linux = makeFakePi();
		createSandboxMxcExtension(linux.fakePi as never, { host: hostFor("linux") });
		expect(linux.tools.sort()).toEqual(["bash", "edit", "write"]);
		expect(Object.hasOwn(linux.definitions.bash, "exposure")).toBe(false);
		expect(linux.commands).toEqual(["permission"]);
	});

	it("does not throw on corrupt shared config and still registers every confined override", () => {
		writeFileSync(
			join(dir, "agent", "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { probeTimeoutMs: 0 } } }),
		);
		const made = makeFakePi();
		expect(() => createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") })).not.toThrow();
		expect(made.tools.sort()).toEqual(["bash", "edit", "write"]);
		expect(made.commands).toEqual(["permission"]);
		expect(takeConfigWarnings().join("\n")).toContain("falling back to defaults");
	});

	it("keeps stale session contexts fail-closed without throwing from session_start", () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		const stale = {
			get hasUI(): boolean {
				throw new Error("stale ctx");
			},
			sessionManager: { getSessionId: () => "stale-parent" },
			ui: {},
		};
		expect(() => made.hooks.session_start({ type: "session_start" }, stale)).not.toThrow();
		getEscalationBroker().linkChild("child", "stale-parent");
		expect(getEscalationBroker().resolveChannel("child")).toBeNull();
	});
});

describe("approval links, reminders and configuration warnings", () => {
	it("wires child create/dispose events and parent registration to the broker", () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		const broker = getEscalationBroker();
		made.hooks.session_start({ type: "session_start" }, parentCtx());
		made.channels["subagents:child:session-created"]({ sessionId: "child-1", parentSessionId: "parent-1" });
		expect(broker.resolveChannel("child-1")).not.toBeNull();
		made.channels["subagents:child:disposed"]({ sessionId: "child-1" });
		expect(broker.resolveChannel("child-1")).toBeNull();
		expect(() => made.channels["subagents:child:session-created"](null)).not.toThrow();
	});

	it("adds one transient proactive reminder and clears it only after normal assistant completion", async () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, {
			host: hostFor("linux"),
			toolDeps: { getConfig: () => DEFAULT_SANDBOX_CONFIG, _toolStorageRoots: [] },
		});
		const target = join(dir, "approved.txt");
		const ctx = {
			...parentCtx("session-reminder"),
			cwd: dir,
			sessionManager: { getSessionId: () => "session-reminder" },
		};
		await made.definitions.write.execute(
			"w-reminder",
			{
				path: target,
				content: "ok",
				sandbox_permissions: "danger-full-access",
				justification: "explicit proactive test",
			},
			undefined,
			undefined,
			ctx,
		);
		const original = [{ role: "system", content: "system" }, { role: "user", content: "request" }];
		const injected = made.hooks.context_with_system({ type: "context_with_system", messages: original }, {});
		expect(injected.messages.slice(0, 2)).toEqual(original);
		expect(injected.messages).toHaveLength(3);
		expect(injected.messages[2].content[0].text).toContain("spent one token");
		made.hooks.message_end({ message: { role: "assistant", stopReason: "error" } }, {});
		expect(made.hooks.context_with_system({ messages: original }, {}).messages).toHaveLength(3);
		made.hooks.message_end({ message: { role: "assistant", stopReason: "stop" } }, {});
		expect(made.hooks.context_with_system({ messages: original }, {})).toBeUndefined();
	});

	it("relays buffered config warnings through notify and retains them when stale notify throws", () => {
		writeFileSync(
			join(dir, "agent", "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { extraWritableDirs: [join(dir, "missing")] } } }),
		);
		const made = makeFakePi();
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		expect(consoleWarn).not.toHaveBeenCalled();
		const ctx = parentCtx();
		made.hooks.session_start({ type: "session_start" }, ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not an existing directory"), "warning");
		expect(processHasUI()).toBe(true);

		writeFileSync(
			join(dir, "agent", "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { extraWritableDirs: [join(dir, "still-missing")] } } }),
		);
		resetSandboxConfigCache();
		ctx.ui.notify.mockImplementation(() => {
			throw new Error("stale notify");
		});
		expect(() => createSandboxMxcExtension(makeFakePi().fakePi as never, { host: hostFor("linux") })).not.toThrow();
		expect(takeConfigWarnings().join("\n")).toContain("still-missing");
	});
});

describe("session shutdown", () => {
	it("preserves real temp on reload, then removes temp, broker registration and subscriptions on shutdown", () => {
		const sessionTemp = createSessionTemp({ _baseDir: join(dir, "session-temp"), _uid: null });
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux"), sessionTemp });
		made.hooks.session_start({ type: "session_start" }, parentCtx());
		getEscalationBroker().linkChild("child-1", "parent-1");
		const root = sessionTemp.ensure("parent-1");
		writeFileSync(join(root, "keep.txt"), "ok");
		made.hooks.session_shutdown({ type: "session_shutdown", reason: "reload" }, {});
		expect(readFileSync(join(root, "keep.txt"), "utf-8")).toBe("ok");
		expect(getEscalationBroker().resolveChannel("child-1")).toBeNull();
		expect(Object.keys(made.channels)).toEqual([]);

		made.hooks.session_shutdown({ type: "session_shutdown", reason: "new" }, {});
		expect(existsSync(root)).toBe(false);
	});
});
