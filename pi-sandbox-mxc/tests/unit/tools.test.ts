import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backends";
import { DEFAULT_SANDBOX_CONFIG, resetSandboxConfigCache } from "../../src/config";
import * as fence from "../../src/fence";
import { hostFor } from "../../src/host";
import { createPermissionState } from "../../src/permission";
import { canonicalPath } from "../../src/policy";
import type { SessionTemp } from "../../src/session-temp";
import { createSandboxTools, type SandboxToolDeps } from "../../src/tools";
import { resetDenialLedgerForTests } from "../../src/denial-ledger";
import { resetEscalationBrokerForTests } from "../../src/escalation-broker";
import { resetProactiveEscalationLimiterForTests } from "../../src/proactive-escalation-limiter";

let dir: string;
let workspace: string;
let tempBase: string;
let outside: string;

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

function fakeSessionTemp(overrides: Partial<SessionTemp> = {}): SessionTemp {
	return {
		path: (sessionId) => join(tempBase, sessionId ?? "process"),
		ensure: vi.fn((sessionId: string | null) => {
			const root = join(tempBase, sessionId ?? "process");
			mkdirSync(root, { recursive: true });
			return root;
		}),
		dispose: vi.fn(),
		...overrides,
	};
}

function makeDeps(overrides: Partial<SandboxToolDeps> = {}) {
	const child = fakeChild();
	const spawnFn = vi.fn(() => child) as SandboxToolDeps["spawnFn"];
	const deps: SandboxToolDeps = {
		cwd: workspace,
		host: hostFor("linux"),
		getConfig: () => DEFAULT_SANDBOX_CONFIG,
		permission: createPermissionState(),
		selected: { runner: "bubblewrap", enforcement: "partial" },
		hooks: {
			nodeExecutable: "node-mxc",
			runnerPath: join(dir, "mxc-runner.js"),
			probePath: join(dir, "mxc-probe.js"),
			existsSync: () => true,
		},
		spawnFn,
		sessionTemp: fakeSessionTemp(),
		...overrides,
	};
	return { deps, child, spawnFn: spawnFn as ReturnType<typeof vi.fn> };
}

function toolCtx(overrides: Record<string, unknown> = {}) {
	return {
		hasUI: true,
		mode: "tui",
		cwd: workspace,
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => "session-1",
			getSessionFile: () => join(dir, "session.jsonl"),
		},
		ui: { select: vi.fn(async () => "Allow once"), input: vi.fn(async () => undefined), notify: vi.fn() },
		...overrides,
	} as never;
}

function fakePowerShellBuilder(cwd: string, opts?: unknown) {
	return {
		name: "powershell",
		label: "powershell",
		description: "Run PowerShell commands",
		promptSnippet: "Run PowerShell commands",
		promptGuidelines: ["Prefer the native shell"],
		parameters: { type: "object", properties: { command: { type: "string" } } },
		async execute(_id: string, params: { command?: string }) {
			return { content: [{ type: "text" as const, text: `ran ${params.command ?? ""} in ${cwd}` }] };
		},
		opts,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-tools-"));
	workspace = realpathSync.native(mkdirSync(join(dir, "workspace"), { recursive: true }) ?? join(dir, "workspace"));
	tempBase = join(dir, "temp");
	outside = join(dir, "outside");
	mkdirSync(tempBase, { recursive: true });
	mkdirSync(outside, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
});

afterEach(() => {
	resetDenialLedgerForTests();
	resetEscalationBrokerForTests();
	resetProactiveEscalationLimiterForTests();
	resetSandboxConfigCache();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("tool registration and shell admission", () => {
	it("creates bash/write/edit everywhere and adds PowerShell plus hidden bash only for Windows", () => {
		for (const platform of ["linux", "darwin"] as const) {
			const tools = createSandboxTools(makeDeps({ host: hostFor(platform) }).deps);
			expect(Object.keys(tools)).toEqual(["bash", "write", "edit", "powershell"]);
			expect(tools.powershell).toBeUndefined();
			expect(Object.hasOwn(tools.bash, "exposure")).toBe(false);
		}
		const windows = createSandboxTools(
			makeDeps({
				host: hostFor("win32"),
				selected: { runner: "processcontainer", enforcement: "partial" },
				_hostCreatePowerShellToolDefinition: fakePowerShellBuilder,
			}).deps,
		);
		expect(windows.powershell?.name).toBe("powershell");
		expect(windows.bash.exposure).toBe("hidden");
	});

	it("refuses a confined Windows bash call before any spawn", async () => {
		const { deps, spawnFn } = makeDeps({
			host: hostFor("win32"),
			selected: { runner: "processcontainer", enforcement: "partial" },
			_hostCreatePowerShellToolDefinition: fakePowerShellBuilder,
		});
		const { bash } = createSandboxTools(deps);
		await expect(bash.execute("b-win-denied", { command: "echo no" }, undefined, undefined, toolCtx())).rejects.toThrow(
			/bash is not supported on Windows[\s\S]*NOT executed/,
		);
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("danger-full-access executes the original bash argv directly and still injects session temp", async () => {
		const { deps, child, spawnFn } = makeDeps({
			host: hostFor("win32"),
			getConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "danger-full-access" }),
			_hostCreatePowerShellToolDefinition: fakePowerShellBuilder,
		});
		const { bash } = createSandboxTools(deps);
		const pending = bash.execute("b-danger", { command: "Write-Output ok" }, undefined, undefined, toolCtx());
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1));
		child.emit("close", 0);
		await pending;
		const [program, args, options] = spawnFn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
		expect(program).toBe("bash");
		expect(args).toEqual(["-c", "Write-Output ok"]);
		expect(options.env).toMatchObject({
			TMPDIR: join(tempBase, "session-1"),
			TMP: join(tempBase, "session-1"),
			TEMP: join(tempBase, "session-1"),
		});
	});

	it("builds the unchanged MXC helper prefix before the original shell argv", async () => {
		const { deps, child, spawnFn } = makeDeps();
		const { bash } = createSandboxTools(deps);
		const pending = bash.execute("b-confined", { command: "printf ok" }, undefined, undefined, toolCtx());
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1));
		child.emit("close", 0);
		await pending;
		const [program, args] = spawnFn.mock.calls[0] as [string, string[]];
		expect(program).toBe("node-mxc");
		expect(args).toEqual([
			join(dir, "mxc-runner.js"),
			"--backend",
			"bubblewrap",
			"--workspace",
			canonicalPath(workspace),
			"--temp",
			realpathSync.native(join(tempBase, "session-1")),
			"--mode",
			"workspace-write",
			"--probe-timeout",
			"5000",
			"--protected",
			join(workspace, CONFIG_DIR_NAME),
			"--protected-canonical",
			join(workspace, CONFIG_DIR_NAME),
			"--",
			"bash",
			"-c",
			"printf ok",
		]);
	});
});

describe("file fences and per-call workspace spelling", () => {
	it("uses the fenced write/edit operations for real host tool calls", async () => {
		const { deps } = makeDeps();
		const { write, edit } = createSandboxTools(deps);
		const target = join(workspace, "note.txt");
		await write.execute("w-inside", { path: target, content: "before" }, undefined, undefined, toolCtx());
		await edit.execute(
			"e-inside",
			{ path: target, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			toolCtx(),
		);
		expect(readFileSync(target, "utf-8")).toBe("after");
		const denied = join(outside, "denied.txt");
		await expect(write.execute("w-outside", { path: denied, content: "no" }, undefined, undefined, toolCtx())).rejects.toThrow(
			/file access denied under workspace-write mode/,
		);
		expect(existsSync(denied)).toBe(false);
	});

	it("preserves the original absolute workspace alias into confine and FencePolicy", async () => {
		const alias = join(dir, "workspace-alias");
		symlinkSync(workspace, alias, "junction");
		const { deps, child, spawnFn } = makeDeps();
		const fenceSpy = vi.spyOn(fence, "assertWriteAllowed");
		const { bash, write } = createSandboxTools(deps);
		const ctx = toolCtx({ cwd: alias });
		const pending = bash.execute("b-alias", { command: "pwd" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1));
		child.emit("close", 0);
		await pending;
		const [, args] = spawnFn.mock.calls[0] as [string, string[]];
		expect(args).toContain(canonicalPath(workspace));
		expect(args).toContain(join(alias, CONFIG_DIR_NAME));
		expect(args).toContain(join(workspace, CONFIG_DIR_NAME));

		await write.execute("w-alias", { path: join(alias, "ok.txt"), content: "ok" }, undefined, undefined, ctx);
		expect(fenceSpy).toHaveBeenCalledWith(
			join(alias, "ok.txt"),
			expect.objectContaining({ workspaceRoot: alias }),
		);
		await expect(
			write.execute(
				"w-alias-protected",
				{ path: join(alias, CONFIG_DIR_NAME, "settings.json"), content: "no" },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow(/project configuration directory/);
	});

	it("passes trusted per-call context and the actual selected backend to config resolution", async () => {
		const getConfig = vi.fn(() => DEFAULT_SANDBOX_CONFIG);
		const { deps } = makeDeps({ getConfig });
		const { write } = createSandboxTools(deps);
		await write.execute(
			"w-config",
			{ path: join(workspace, "config.txt"), content: "ok" },
			undefined,
			undefined,
			toolCtx({ isProjectTrusted: () => true }),
		);
		expect(getConfig).toHaveBeenCalledExactlyOnceWith({
			cwd: workspace,
			projectTrusted: true,
			platform: "linux",
			selected: deps.selected,
			hooks: deps.hooks,
		});
	});

	it("fails closed without spawning or writing when config resolution throws", async () => {
		const { deps, spawnFn } = makeDeps({
			getConfig: () => {
				throw new Error("bad config");
			},
		});
		const { bash, write } = createSandboxTools(deps);
		await expect(bash.execute("b-bad-config", { command: "echo no" }, undefined, undefined, toolCtx())).rejects.toThrow(
			"bad config",
		);
		await expect(
			write.execute("w-bad-config", { path: join(workspace, "no.txt"), content: "no" }, undefined, undefined, toolCtx()),
		).rejects.toThrow("bad config");
		expect(spawnFn).not.toHaveBeenCalled();
		expect(existsSync(join(workspace, "no.txt"))).toBe(false);
	});
});

describe("runner selection per tool call", () => {
	function writeSettings(root: string, section: Record<string, unknown>): void {
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "settings.json"), JSON.stringify({ extensionSettings: { "pi-sandbox": section } }));
	}

	it("reselects with the effective project timeout and passes it through createSandboxTools to confine", async () => {
		writeSettings(join(dir, "agent"), { mode: "danger-full-access", probeTimeoutMs: 1234 });
		writeSettings(join(workspace, CONFIG_DIR_NAME), { mode: "workspace-write", probeTimeoutMs: 1 });
		const probe = vi.fn(() => ({ usable: true }));
		const { deps, child, spawnFn } = makeDeps({ getConfig: undefined, selected: undefined });
		deps.hooks = { ...deps.hooks, platform: "linux", runtimeVersions: { node: "26.8.0" }, probe };
		const { bash } = createSandboxTools(deps);
		const pending = bash.execute(
			"b-effective-probe",
			{ command: "printf governed" },
			undefined,
			undefined,
			toolCtx({ isProjectTrusted: () => true }),
		);
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
		child.emit("close", 0);
		await pending;
		expect(probe).toHaveBeenCalledTimes(2);
		expect(probe).toHaveBeenNthCalledWith(1, "bubblewrap", 1234);
		expect(probe).toHaveBeenNthCalledWith(2, "bubblewrap", 1);
		const [, args] = spawnFn.mock.calls[0] as [string, string[]];
		const timeoutIndex = args.indexOf("--probe-timeout");
		expect(args.slice(timeoutIndex, timeoutIndex + 2)).toEqual(["--probe-timeout", "1"]);
	});

	it("uses the effective-timeout verdict to fail closed before execution", async () => {
		writeSettings(join(dir, "agent"), { mode: "read-only", probeTimeoutMs: 1234 });
		writeSettings(join(workspace, CONFIG_DIR_NAME), {
			mode: "workspace-write",
			mxc: { probeTimeoutMs: 2500 },
		});
		const probe = vi.fn((_backend: Backend, timeoutMs: number) =>
			timeoutMs === 1234 ? { usable: true } : { usable: false, detail: "effective host probe timed out" },
		);
		const { deps, spawnFn } = makeDeps({ getConfig: undefined, selected: undefined });
		deps.hooks = { ...deps.hooks, platform: "linux", runtimeVersions: { node: "26.8.0" }, probe };
		const { bash } = createSandboxTools(deps);
		await expect(
			bash.execute(
				"b-effective-unavailable",
				{ command: "printf no" },
				undefined,
				undefined,
				toolCtx({ isProjectTrusted: () => true }),
			),
		).rejects.toThrow(/effective host probe timed out/u);
		expect(probe).toHaveBeenCalledTimes(2);
		expect(probe).toHaveBeenNthCalledWith(1, "bubblewrap", 1234);
		expect(probe).toHaveBeenNthCalledWith(2, "bubblewrap", 2500);
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("keeps an unavailable governed backend fail-closed with one probe and no spawn", async () => {
		writeSettings(join(dir, "agent"), { mode: "read-only", probeTimeoutMs: 1234 });
		writeSettings(join(workspace, CONFIG_DIR_NAME), { mode: "workspace-write" });
		const probe = vi.fn(() => ({ usable: false }));
		const { deps, spawnFn } = makeDeps({ getConfig: undefined, selected: undefined });
		deps.hooks = { ...deps.hooks, platform: "linux", runtimeVersions: { node: "26.8.0" }, probe };
		const { bash } = createSandboxTools(deps);
		await expect(
			bash.execute(
				"b-unavailable-once",
				{ command: "printf no" },
				undefined,
				undefined,
				toolCtx({ isProjectTrusted: () => true }),
			),
		).rejects.toThrow(/SANDBOX_UNAVAILABLE/u);
		expect(probe).toHaveBeenCalledExactlyOnceWith("bubblewrap", 1234);
		expect(spawnFn).not.toHaveBeenCalled();
	});
});

describe("decorated tool assembly", () => {
	it("adds nullable escalation schemas to bash, write, edit and PowerShell", () => {
		const tools = createSandboxTools(
			makeDeps({
				host: hostFor("win32"),
				selected: { runner: "processcontainer", enforcement: "partial" },
				_hostCreatePowerShellToolDefinition: fakePowerShellBuilder,
			}).deps,
		);
		for (const tool of [tools.bash, tools.write, tools.edit, tools.powershell]) {
			expect(tool).toBeDefined();
			expect(tool?.parameters).toMatchObject({
				properties: {
					sandbox_permissions: {
						anyOf: [
							{ type: "string", const: "workspace-write" },
							{ type: "string", const: "danger-full-access" },
							{ type: "null" },
						],
					},
					justification: { anyOf: [{ type: "string" }, { type: "null" }] },
				},
			});
		}
	});

	it("chains base prepareArguments before stripping string null and blank placeholders", () => {
		const basePrepareArguments = vi.fn((args: Record<string, unknown>) => ({
			...args,
			command: `base:${String(args.command)}`,
		}));
		const tools = createSandboxTools(
			makeDeps({
				host: hostFor("win32"),
				selected: { runner: "processcontainer", enforcement: "partial" },
				_hostCreatePowerShellToolDefinition: ((cwd: string, opts?: unknown) => ({
					...fakePowerShellBuilder(cwd, opts),
					prepareArguments: basePrepareArguments,
				})) as never,
			}).deps,
		);
		const prepare = (tool: { prepareArguments?: (args: unknown) => unknown }, args: Record<string, unknown>) => {
			expect(tool.prepareArguments).toBeTypeOf("function");
			return tool.prepareArguments?.(args);
		};
		expect(prepare(tools.bash, { command: "echo ok", sandbox_permissions: "null", justification: " " })).toEqual({
			command: "echo ok",
		});
		expect(
			prepare(tools.write, { path: "note.txt", content: "body", sandbox_permissions: " NULL ", justification: "\t" }),
		).toEqual({ path: "note.txt", content: "body" });
		expect(
			prepare(tools.edit, {
				path: "note.txt",
				oldText: "before",
				newText: "after",
				sandbox_permissions: "null",
				justification: "",
			}),
		).toEqual({ path: "note.txt", edits: [{ oldText: "before", newText: "after" }] });
		expect(prepare(tools.powershell ?? {}, { command: "echo ok", sandbox_permissions: "null", justification: " " })).toEqual({
			command: "base:echo ok",
		});
		expect(basePrepareArguments).toHaveBeenCalledExactlyOnceWith({
			command: "echo ok",
			sandbox_permissions: "null",
			justification: " ",
		});
	});
});
