import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandboxMxcExtension } from "../../index";
import { DEFAULT_SANDBOX_CONFIG, resetSandboxConfigCache } from "../../src/config";
import { takeConfigWarnings, resetConfigWarningStateForTests } from "../../src/config-warnings";
import { resetDenialLedgerForTests } from "../../src/denial-ledger";
import { getEscalationBroker, resetEscalationBrokerForTests } from "../../src/escalation-broker";
import { hostFor } from "../../src/host";
import { processPermissionState } from "../../src/permission";
import { resetProactiveEscalationLimiterForTests } from "../../src/proactive-escalation-limiter";
import { createSandboxTools } from "../../src/tools";
import { createPermissionState } from "../../src/permission";
import { canonicalPath } from "../../src/policy";

let dir: string;
let workspace: string;
let outside: string;
let tempBase: string;

function makeFakePi() {
	const definitions: Record<string, any> = {};
	const hooks: Record<string, (event: any, ctx: any) => any> = {};
	const channels: Record<string, (data: unknown) => void> = {};
	const fakePi = {
		registerTool: (tool: any) => {
			definitions[tool.name] = tool;
		},
		registerCommand: () => {},
		getActiveTools: () => ["bash", "edit", "write"],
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
	return { fakePi, definitions, hooks, channels };
}

function fakeChild() {
	const child = new EventEmitter() as EventEmitter & {
		stdout: PassThrough;
		stderr: PassThrough;
		kill: ReturnType<typeof vi.fn>;
	};
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.kill = vi.fn(() => true);
	return child;
}

function fakeSessionTemp() {
	return {
		path: (sessionId: string | null) => join(tempBase, sessionId ?? "process"),
		ensure: (sessionId: string | null) => {
			const root = join(tempBase, sessionId ?? "process");
			mkdirSync(root, { recursive: true });
			return root;
		},
		dispose: vi.fn(),
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-forwarding-"));
	workspace = join(dir, "workspace");
	outside = join(dir, "outside");
	tempBase = join(dir, "temp");
	for (const path of [workspace, outside, tempBase, join(dir, "agent")]) mkdirSync(path, { recursive: true });
	workspace = realpathSync.native(workspace);
	outside = realpathSync.native(outside);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
});

afterEach(() => {
	processPermissionState.override = null;
	resetEscalationBrokerForTests();
	resetDenialLedgerForTests();
	resetProactiveEscalationLimiterForTests();
	resetSandboxConfigCache();
	resetConfigWarningStateForTests();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("child approval through the assembled extension", () => {
	it("links a child to the parent UI for one approved write, then fails closed after disposal", async () => {
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, { host: hostFor("linux") });
		const parentSelect = vi.fn(async () => "Allow once");
		made.hooks.session_start({ type: "session_start" }, {
			hasUI: true,
			mode: "tui",
			sessionManager: { getSessionId: () => "parent-1" },
			ui: { select: parentSelect, input: vi.fn(async () => undefined), notify: vi.fn() },
		});
		made.channels["subagents:child:session-created"]({ sessionId: "child-1", parentSessionId: "parent-1" });

		const { write } = createSandboxTools({
			cwd: workspace,
			host: hostFor("linux"),
			getConfig: () => DEFAULT_SANDBOX_CONFIG,
			permission: createPermissionState(),
			sessionTemp: fakeSessionTemp(),
			_toolStorageRoots: [],
		});
		const childCtx = {
			hasUI: false,
			cwd: workspace,
			sessionManager: { getSessionId: () => "child-1" },
			ui: { select: vi.fn(async () => "Allow once") },
		} as never;
		const target = join(outside, "approved.txt");
		await write.execute(
			"child-approved",
			{
				path: target,
				content: "ok",
				sandbox_permissions: "danger-full-access",
				justification: "parent-approved integration write",
			},
			undefined,
			undefined,
			childCtx,
		);
		expect(readFileSync(target, "utf-8")).toBe("ok");
		expect(parentSelect).toHaveBeenCalledTimes(1);
		expect(parentSelect.mock.calls[0][1]).toEqual(["Deny", "Allow once"]);
		expect(getEscalationBroker().resolveChannel("child-1")).not.toBeNull();

		made.channels["subagents:child:disposed"]({ sessionId: "child-1" });
		const denied = join(outside, "after-dispose.txt");
		await expect(
			write.execute(
				"child-after-dispose",
				{
					path: denied,
					content: "no",
					sandbox_permissions: "danger-full-access",
					justification: "must not execute",
				},
				undefined,
				undefined,
				childCtx,
			),
		).rejects.toThrow(/no approval channel is available/);
		expect(existsSync(denied)).toBe(false);
		expect(parentSelect).toHaveBeenCalledTimes(1);
	});
});

describe("full tool chain with shared custom-runner fields", () => {
	it("keeps shared mode/roots but spawns only the unchanged MXC prefix and zero custom runners", async () => {
		const extra = join(dir, "extra");
		mkdirSync(extra);
		const customRunner = join(dir, "custom-runner");
		writeFileSync(
			join(dir, "agent", "settings.json"),
			JSON.stringify({
				extensionSettings: {
					"pi-sandbox": {
						mode: "workspace-write",
						extraWritableDirs: [extra],
						runnerCommand: [customRunner, "--legacy-flag"],
						runnerFailureSignatures: ["legacy-fatal: "],
					},
				},
			}),
		);
		const child = fakeChild();
		const spawnFn = vi.fn(() => child);
		const runnerPath = join(dir, "mxc-runner.js");
		const made = makeFakePi();
		createSandboxMxcExtension(made.fakePi as never, {
			host: hostFor("linux"),
			sessionTemp: fakeSessionTemp(),
			toolDeps: {
				selected: { runner: "bubblewrap", enforcement: "partial" },
				hooks: {
					nodeExecutable: "node-mxc",
					runnerPath,
					probePath: join(dir, "mxc-probe.js"),
					existsSync: () => true,
				},
				spawnFn: spawnFn as never,
				_toolStorageRoots: [],
			},
		});
		const ctx = {
			hasUI: true,
			mode: "tui",
			cwd: workspace,
			isProjectTrusted: () => false,
			sessionManager: {
				getSessionId: () => "runner-session",
				getSessionFile: () => join(dir, "session.jsonl"),
			},
			ui: { select: vi.fn(), input: vi.fn(), notify: vi.fn() },
		} as never;
		const pending = made.definitions.bash.execute("runner-fields", { command: "echo mxc" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1));
		child.emit("close", 0);
		await pending;

		expect(spawnFn.mock.calls.filter(([program]) => program === customRunner)).toHaveLength(0);
		const [program, args] = spawnFn.mock.calls[0] as [string, string[]];
		expect(program).toBe("node-mxc");
		expect(args).toEqual([
			runnerPath,
			"--backend",
			"bubblewrap",
			"--workspace",
			canonicalPath(workspace),
			"--temp",
			realpathSync.native(join(tempBase, "runner-session")),
			"--mode",
			"workspace-write",
			"--probe-timeout",
			"5000",
			"--writable",
			canonicalPath(extra),
			"--protected",
			join(workspace, CONFIG_DIR_NAME),
			"--protected-canonical",
			join(workspace, CONFIG_DIR_NAME),
			"--",
			"bash",
			"-c",
			"echo mxc",
		]);
		expect(args).not.toContain(customRunner);
		expect(args).not.toContain("--legacy-flag");
		expect(args).not.toContain("legacy-fatal: ");
		expect(takeConfigWarnings().join("\n")).toContain("both fields are ignored");
	});
});
