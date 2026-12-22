import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPowerShellToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandboxMxcExtension } from "../../index";
import { resetSandboxConfigCache } from "../../src/config";
import {
	processHasUI,
	resetConfigWarningStateForTests,
	takeConfigWarnings,
} from "../../src/config-warnings";
import { getDenialLedger, resetDenialLedgerForTests } from "../../src/denial-ledger";
import { getEscalationBroker, resetEscalationBrokerForTests } from "../../src/escalation-broker";
import { hostFor } from "../../src/host";
import { processPermissionState } from "../../src/permission";
import { resetProactiveEscalationLimiterForTests } from "../../src/proactive-escalation-limiter";
import { createSessionTemp, sessionTempKey } from "../../src/session-temp";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";

let dir: string;

function makeFakePi(builtinTools: Record<string, any> = {}) {
	const tools: string[] = Object.keys(builtinTools);
	const definitions: Record<string, any> = { ...builtinTools };
	const sources: Record<string, string> = Object.fromEntries(Object.keys(builtinTools).map((name) => [name, "builtin"]));
	const commands: string[] = [];
	const commandHandlers: Record<string, any> = {};
	const hooks: Record<string, (event: any, ctx: any) => any> = {};
	const channels: Record<string, (data: unknown) => void> = {};
	const fakePi = {
		registerTool: (tool: any) => {
			if (!tools.includes(tool.name)) tools.push(tool.name);
			definitions[tool.name] = tool;
			sources[tool.name] = "@yandy0725/pi-sandbox-mxc";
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
	return { fakePi, tools, definitions, sources, commands, commandHandlers, hooks, channels };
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
	resetConfigWarningStateForTests();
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
		expect(takeConfigWarnings().join("\n")).toContain("invalid probeTimeoutMs");
	});

	it("replaces the real builtin PowerShell with a fail-closed package tool when its builder throws", async () => {
		const builtinExec = vi.fn(async () => ({ exitCode: 0 }));
		const builtin = createPowerShellToolDefinition(dir, { operations: { exec: builtinExec } });
		const made = makeFakePi({ powershell: builtin });
		const spawnFn = vi.fn();
		createSandboxMxcExtension(made.fakePi as never, {
			host: hostFor("win32"),
			toolDeps: {
				_hostCreatePowerShellToolDefinition: () => {
					throw new Error("simulated host PowerShell schema failure");
				},
				spawnFn,
			},
		});

		let failure: unknown;
		try {
			await made.definitions.powershell.execute(
				"ps-builder-failed",
				{ command: "Write-Output must-not-run" },
				undefined,
				undefined,
				{
					...parentCtx("powershell-builder-failure"),
					cwd: dir,
					sessionManager: {
						getSessionId: () => "powershell-builder-failure",
						getSessionFile: () => join(dir, "session.jsonl"),
					},
				},
			);
		} catch (error) {
			failure = error;
		}
		expect.soft(made.sources.powershell).toBe("@yandy0725/pi-sandbox-mxc");
		expect.soft(failure).toBeInstanceOf(Error);
		expect.soft(String(failure)).toMatch(/PowerShell.*NOT executed/);
		expect.soft(builtinExec).not.toHaveBeenCalled();
		expect(spawnFn).not.toHaveBeenCalled();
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

describe("config warning relay matrix", () => {
	function bufferWarning(label: string): ReturnType<typeof makeFakePi> {
		writeFileSync(
			join(dir, "agent", "settings.json"),
			JSON.stringify({ extensionSettings: { "pi-sandbox": { extraWritableDirs: [join(dir, label)] } } }),
		);
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		return made;
	}

	it("uses notify when hasUI exposes a live notify method", () => {
		const made = bufferWarning("notify-missing");
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const ctx = parentCtx("warning-ui");
		made.hooks.session_start({ type: "session_start" }, ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("notify-missing"), "warning");
		expect(consoleWarn).not.toHaveBeenCalled();
		expect(processHasUI()).toBe(true);
	});

	it.each(["print", "json"] as const)("writes buffered warnings to stderr in no-UI %s mode", (mode) => {
		const made = bufferWarning(`${mode}-missing`);
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const ctx = { ...parentCtx(`warning-${mode}`), hasUI: false, mode, ui: { notify: vi.fn() } };
		made.hooks.session_start({ type: "session_start" }, ctx);
		expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining(`${mode}-missing`));
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(takeConfigWarnings()).toEqual([]);
		expect(processHasUI()).toBe(false);
	});

	it("keeps no-UI RPC warnings buffered without stderr or notify", () => {
		const made = bufferWarning("rpc-missing");
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const ctx = { ...parentCtx("warning-rpc"), hasUI: false, mode: "rpc", ui: { notify: vi.fn() } };
		made.hooks.session_start({ type: "session_start" }, ctx);
		expect(consoleWarn).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(takeConfigWarnings().join("\n")).toContain("rpc-missing");
		expect(processHasUI()).toBe(false);
	});
});

describe("session shutdown", () => {
	it("clears the current no-UI session's denial ledger on shutdown", () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		const ctx = { ...parentCtx("headless-shutdown"), hasUI: false, mode: "json" };
		made.hooks.session_start({ type: "session_start" }, ctx);
		getDenialLedger().record("headless-shutdown", "command");
		made.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(getDenialLedger().consume("headless-shutdown", "command")).toBe(false);
	});

	it("forgets a replaced no-UI session ledger and still clears its replacement", () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		made.hooks.session_start(
			{ type: "session_start" },
			{ ...parentCtx("headless-old"), hasUI: false, mode: "rpc" },
		);
		getDenialLedger().record("headless-old", "operation");
		made.hooks.session_start(
			{ type: "session_start" },
			{ ...parentCtx("headless-new"), hasUI: false, mode: "rpc" },
		);
		expect(getDenialLedger().consume("headless-old", "operation")).toBe(false);
		getDenialLedger().record("headless-new", "command");
		made.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(getDenialLedger().consume("headless-new", "command")).toBe(false);
	});
	it("hands real temp ownership to a second factory and deletes it on final shutdown without another ensure", () => {
		const base = join(dir, "session-temp");
		const firstTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const first = makeFakePi();
		createSandboxMxcExtension(first.fakePi as never, { host: hostFor("linux"), sessionTemp: firstTemp });
		first.hooks.session_start({ type: "session_start" }, parentCtx("reload-session"));
		getEscalationBroker().linkChild("child-1", "reload-session");
		const root = firstTemp.ensure("reload-session");
		const marker = join(base, `.${sessionTempKey("reload-session")}.pid`);
		writeFileSync(join(root, "keep.txt"), "ok");
		first.hooks.session_shutdown({ type: "session_shutdown", reason: "reload" }, {});
		expect(readFileSync(join(root, "keep.txt"), "utf-8")).toBe("ok");
		expect(getEscalationBroker().resolveChannel("child-1")).toBeNull();
		expect(Object.keys(first.channels)).toEqual([]);

		const secondTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const second = makeFakePi();
		createSandboxMxcExtension(second.fakePi as never, { host: hostFor("linux"), sessionTemp: secondTemp });
		second.hooks.session_start({ type: "session_start", reason: "reload" }, parentCtx("reload-session"));
		expect(readFileSync(join(root, "keep.txt"), "utf-8")).toBe("ok");
		second.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(existsSync(root)).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});

	it("does not let a colliding ordinary session adopt or delete the reloaded session's temp", () => {
		const base = join(dir, "session-temp-collision");
		const sessionA = "a/b";
		const sessionB = "a\\b";
		const firstTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const first = makeFakePi();
		createSandboxMxcExtension(first.fakePi as never, { host: hostFor("linux"), sessionTemp: firstTemp });
		first.hooks.session_start({ type: "session_start" }, parentCtx(sessionA));
		const rootA = firstTemp.ensure(sessionA);
		const markerA = join(base, `.${sessionTempKey(sessionA)}.pid`);
		writeFileSync(join(rootA, "active.txt"), "session A");
		first.hooks.session_shutdown({ type: "session_shutdown", reason: "reload" }, {});

		const replacementTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const replacement = makeFakePi();
		createSandboxMxcExtension(replacement.fakePi as never, {
			host: hostFor("linux"),
			sessionTemp: replacementTemp,
		});
		replacement.hooks.session_start({ type: "session_start", reason: "reload" }, parentCtx(sessionA));

		const otherTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const other = makeFakePi();
		createSandboxMxcExtension(other.fakePi as never, { host: hostFor("linux"), sessionTemp: otherTemp });
		other.hooks.session_start({ type: "session_start" }, parentCtx(sessionB));
		other.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});

		const payload = existsSync(join(rootA, "active.txt")) ? readFileSync(join(rootA, "active.txt"), "utf-8") : null;
		const markerSurvives = existsSync(markerA);
		replacement.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(payload).toBe("session A");
		expect(markerSurvives).toBe(true);
		expect(existsSync(rootA)).toBe(false);
		expect(existsSync(markerA)).toBe(false);
	});

	it("does not let a stale reload owner delete the replacement owner's active temp", () => {
		const base = join(dir, "session-temp-stale");
		const firstTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const first = makeFakePi();
		createSandboxMxcExtension(first.fakePi as never, { host: hostFor("linux"), sessionTemp: firstTemp });
		first.hooks.session_start({ type: "session_start" }, parentCtx("reload-session"));
		const root = firstTemp.ensure("reload-session");
		writeFileSync(join(root, "active.txt"), "new owner");
		first.hooks.session_shutdown({ type: "session_shutdown", reason: "reload" }, {});

		const secondTemp = createSessionTemp({ _baseDir: base, _uid: null });
		const second = makeFakePi();
		createSandboxMxcExtension(second.fakePi as never, { host: hostFor("linux"), sessionTemp: secondTemp });
		second.hooks.session_start({ type: "session_start", reason: "reload" }, parentCtx("reload-session"));
		first.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(readFileSync(join(root, "active.txt"), "utf-8")).toBe("new owner");
		expect(existsSync(join(base, `.${sessionTempKey("reload-session")}.pid`))).toBe(true);

		second.hooks.session_shutdown({ type: "session_shutdown", reason: "quit" }, {});
		expect(existsSync(root)).toBe(false);
	});
});
