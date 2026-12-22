import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createPermissionCommand,
	createPermissionState,
	createPermissionStatusDescriber,
	processPermissionState,
} from "../../src/permission";
import { hostFor } from "../../src/host";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import type { Backend, SelectedRunner } from "../../src/backends";

function makeCtx() {
	return { ui: { notify: vi.fn() } };
}

afterEach(async () => {
	// processPermissionState 现在是进程级 globalThis 单例：跨用例/跨文件必须复位
	const { resetPermissionStateForTests } = await import("../../src/permission");
	resetPermissionStateForTests();
	vi.resetModules();
});

describe("MXC permission state isolation", () => {
	it("uses only the MXC global symbol and never the pi-sandbox slot", () => {
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox-mxc:permission-state")]).toBe(
			processPermissionState,
		);
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox:permission-state")]).not.toBe(
			processPermissionState,
		);
	});
});

describe("createPermissionCommand", () => {
	// spec 2026-12-02 §7：状态行要显示会话 temp 根，命令层把会话 id 交给 describeStatus。
	it("no args: passes the command-session session id to describeStatus, or null when it cannot be read", async () => {
		const describeStatus = vi.fn(() => "S");
		const cmd = createPermissionCommand({ state: createPermissionState(), describeStatus });
		await cmd.handler("", { ui: { notify: vi.fn() }, cwd: "/some/session/cwd", sessionManager: { getSessionId: () => "s-1" } });
		expect(describeStatus).toHaveBeenLastCalledWith("/some/session/cwd", "s-1", expect.objectContaining({ cwd: "/some/session/cwd" }));
		await cmd.handler("", {
			ui: { notify: vi.fn() },
			cwd: "/some/session/cwd",
			sessionManager: { getSessionId: () => { throw new Error("stale ctx"); } },
		});
		expect(describeStatus).toHaveBeenLastCalledWith("/some/session/cwd", null, expect.objectContaining({ cwd: "/some/session/cwd" }));
	});
	it("no args: notifies the status text (describeStatus gets \"\" when ctx has no cwd)", async () => {
		const state = createPermissionState();
		const describeStatus = vi.fn(() => "STATUS-BLOCK");
		const cmd = createPermissionCommand({ state, describeStatus });
		const ctx = makeCtx();
		await cmd.handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith("STATUS-BLOCK", "info");
		expect(describeStatus).toHaveBeenCalledWith("", null, ctx); // C2：无 cwd 时空串，由 index 回落 activate cwd；无会话身份时 null
		expect(state.override).toBeNull();
	});
	it("no args: passes the command-session ctx.cwd through to describeStatus (C2)", async () => {
		const describeStatus = vi.fn(() => "S");
		const cmd = createPermissionCommand({ state: createPermissionState(), describeStatus });
		const ctx = { ...makeCtx(), cwd: "/some/session/cwd" };
		await cmd.handler("", ctx);
		expect(describeStatus).toHaveBeenCalledWith("/some/session/cwd", null, ctx);
	});
	it("valid mode: sets the process-level override", async () => {
		const state = createPermissionState();
		const cmd = createPermissionCommand({ state, describeStatus: () => "" });
		const ctx = makeCtx();
		await cmd.handler("danger-full-access", ctx);
		expect(state.override).toBe("danger-full-access");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("danger-full-access"), "info");
	});
	it("invalid mode: error notify listing the three modes, override untouched", async () => {
		const state = createPermissionState();
		const cmd = createPermissionCommand({ state, describeStatus: () => "" });
		const ctx = makeCtx();
		await cmd.handler("yolo", ctx);
		expect(state.override).toBeNull();
		const [msg, level] = ctx.ui.notify.mock.calls[0];
		expect(level).toBe("error");
		expect(msg).toContain("read-only");
		expect(msg).toContain("workspace-write");
		expect(msg).toContain("danger-full-access");
	});
	it("argument completions filter by prefix and carry value+label", () => {
		const cmd = createPermissionCommand({ state: createPermissionState(), describeStatus: () => "" });
		expect(cmd.getArgumentCompletions("w")).toEqual([{ value: "workspace-write", label: "workspace-write" }]);
		expect(cmd.getArgumentCompletions("")).toHaveLength(3);
	});
});

describe("processPermissionState 跨模块实例共享（异 cwd 子会话 / reload 会重新 import 扩展）", () => {
	it("模块被重新 import 后仍是同一对象，且能看到已设的覆盖", async () => {
		const { processPermissionState } = await import("../../src/permission");
		processPermissionState.override = "danger-full-access";

		// 模拟宿主的扩展模块缓存失效：loader 以 (cwd, generation) 为令牌，令牌变化即
		// clearExtensionCache() + createJiti({ moduleCache: false }) 重新 import
		//（pi dist/core/extensions/loader.js）；vitest 的 resetModules 等价于此。
		vi.resetModules();
		const { processPermissionState: reimported } = await import("../../src/permission");

		expect(reimported).toBe(processPermissionState); // 必须是同一个 globalThis 单例
		expect(reimported.override).toBe("danger-full-access"); // 父会话设的覆盖对“新 import 的实例”可见
	});

	it("resetPermissionStateForTests 清掉全局槽位，下一次 import 回到默认状态", async () => {
		const mod = await import("../../src/permission");
		mod.processPermissionState.override = "read-only";
		mod.resetPermissionStateForTests();

		vi.resetModules();
		const { processPermissionState: fresh } = await import("../../src/permission");

		expect(fresh).not.toBe(mod.processPermissionState); // 旧引用已脱离全局槽位
		expect(fresh.override).toBeNull();
	});
});

describe("createPermissionStatusDescriber", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-permission-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function fixture(platform: NodeJS.Platform, backend: Backend) {
		const state = createPermissionState();
		const config = { ...DEFAULT_SANDBOX_CONFIG, extraWritableDirs: [join(dir, "extra")] };
		const selected: SelectedRunner = { runner: backend, enforcement: "partial" };
		const sessionTemp = {
			path: vi.fn(() => join(dir, "session-temp")),
			ensure: vi.fn(() => {
				throw new Error("/permission must not create temp");
			}),
		};
		const selectBackend = vi.fn(() => selected);
		const resolveConfig = vi.fn(() => ({ config, projectState: "enabled" as const, runnerKind: backend }));
		const describeStatus = createPermissionStatusDescriber({
			state,
			fallbackCwd: dir,
			host: hostFor(platform),
			sessionTemp,
			getGlobalConfig: () => config,
			selectBackend,
			resolveConfig,
			detectedProfiles: () => ["npm", "pnpm"],
			tempExists: () => false,
			readActiveTools: () => ["powershell"],
		});
		return { state, config, selected, sessionTemp, selectBackend, resolveConfig, describeStatus };
	}

	it.each([
		["win32", "processcontainer"],
		["linux", "bubblewrap"],
		["darwin", "seatbelt"],
	] as const)("displays the selected MXC backend and full status on %s", (platform, backend) => {
		const f = fixture(platform, backend);
		const text = f.describeStatus("", "session-1", { isProjectTrusted: () => true });
		expect(text).toContain("sandbox mode: workspace-write (config default)");
		expect(text).toContain(`MXC backend: ${backend} (partial enforcement)`);
		expect(text).toContain(`workspace: ${realpathSync.native(dir)}`);
		expect(text).toContain("project config: enabled (");
		expect(text).toContain("write/edit: denied");
		expect(text).toContain(`shell: read-only in confined shell (${backend})`);
		expect(text).toContain(`temp: ${join(dir, "session-temp")} (created on first use)`);
		expect(text).toContain(`extra writable: ${join(dir, "extra")}`);
		expect(f.sessionTemp.path).toHaveBeenCalledExactlyOnceWith("session-1");
		expect(f.sessionTemp.ensure).not.toHaveBeenCalled();
		expect(f.resolveConfig).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: dir, projectTrusted: true, platform, selected: f.selected }),
		);
		if (platform === "win32") {
			expect(text).toContain("tool storage: not granted on Windows");
			expect(text).toContain("shell: powershell only");
		} else {
			expect(text).toContain("tool storage: auto (npm, pnpm)");
		}
	});

	it("uses the process override as the effective source and marks grants/protection inactive", () => {
		const f = fixture("linux", "bubblewrap");
		f.state.override = "danger-full-access";
		const text = f.describeStatus(dir, null, { isProjectTrusted: () => true });
		expect(text).toContain("sandbox mode: danger-full-access (/permission override)");
		expect(text).toContain("MXC backend: bypassed (danger-full-access)");
		expect(text).toContain("write/edit: allowed; shell: inactive (danger-full-access)");
		expect(text).toContain("(inactive: danger-full-access)");
		expect(text).toContain(`temp: ${join(dir, "session-temp")}`);
	});

	it("fails closed when project trust is absent or throws", () => {
		for (const statusCtx of [{}, { isProjectTrusted: () => {
			throw new Error("stale ctx");
		} }]) {
			const f = fixture("linux", "bubblewrap");
			f.resolveConfig.mockReturnValue({ config: f.config, projectState: "untrusted", runnerKind: "bubblewrap" });
			const text = f.describeStatus(dir, null, statusCtx);
			expect(f.resolveConfig).toHaveBeenCalledWith(expect.objectContaining({ projectTrusted: false }));
			expect(text).toContain("project config: ignored (project is not trusted)");
		}
	});

	it("distinguishes unsupported project protection and read-only shell protection", () => {
		const f = fixture("linux", "bubblewrap");
		f.resolveConfig.mockReturnValue({ config: { ...f.config, mode: "read-only" }, projectState: "unsupported", runnerKind: "bubblewrap" });
		const text = f.describeStatus(dir, null, { isProjectTrusted: () => true });
		expect(text).toContain("project config: ignored (bubblewrap cannot protect");
		expect(text).toContain("shell: inactive (read-only denies all writes)");
	});

	it("reports unavailable backends, empty roots, off tool storage, and existing temp", () => {
		const f = fixture("darwin", "seatbelt");
		f.config.extraWritableDirs = [];
		f.config.toolStorage = false;
		const off = createPermissionStatusDescriber({
			state: f.state,
			fallbackCwd: dir,
			host: hostFor("darwin"),
			sessionTemp: f.sessionTemp,
			getGlobalConfig: () => f.config,
			selectBackend: () => ({ runner: "unavailable" }),
			resolveConfig: () => ({ config: f.config, projectState: "absent", runnerKind: "unavailable" }),
			tempExists: () => true,
		});
		const text = off(dir, null);
		expect(text).toContain("MXC backend: unavailable (fail-closed: confined commands will be refused)");
		expect(text).toContain("project config: not present");
		expect(text).toContain("extra writable: none");
		expect(text).toContain("tool storage: off");
		expect(text).toContain(`temp: ${join(dir, "session-temp")}`);
		expect(text).not.toContain("created on first use");
		expect(text).toContain("shell: confined shell calls refused (unavailable); write/edit still denied");
	});

	it("shows no detected POSIX storage and Windows activation unknown/not activated", () => {
		const posix = fixture("linux", "bubblewrap");
		const noStorage = createPermissionStatusDescriber({
			state: posix.state,
			fallbackCwd: dir,
			host: hostFor("linux"),
			sessionTemp: posix.sessionTemp,
			getGlobalConfig: () => posix.config,
			selectBackend: () => posix.selected,
			resolveConfig: () => ({ config: posix.config, projectState: "absent", runnerKind: "bubblewrap" }),
			detectedProfiles: () => [],
			tempExists: () => false,
		});
		expect(noStorage(dir, null)).toContain("tool storage: auto (none detected)");

		for (const [readActiveTools, expected] of [
			[() => undefined, "activation unknown"],
			[() => {
				throw new Error("stale");
			}, "activation unknown"],
			[() => ["bash"], "not activated"],
		] as const) {
			const win = fixture("win32", "processcontainer");
			const describe = createPermissionStatusDescriber({
				state: win.state,
				fallbackCwd: dir,
				host: hostFor("win32"),
				sessionTemp: win.sessionTemp,
				getGlobalConfig: () => win.config,
				selectBackend: () => win.selected,
				resolveConfig: () => ({ config: win.config, projectState: "absent", runnerKind: "processcontainer" }),
				tempExists: () => false,
				readActiveTools,
			});
			expect(describe(dir, null)).toContain(`shell: powershell only (${expected})`);
		}
	});

	it("reports Windows danger-full-access as unconfined instead of powershell-only", () => {
		const f = fixture("win32", "processcontainer");
		f.state.override = "danger-full-access";
		const text = f.describeStatus(dir, null, { isProjectTrusted: () => true });
		expect(text).toContain("shell: unconfined (danger-full-access; confinement inactive)");
		expect(text).not.toContain("shell: powershell only");
	});

	it("marks tool storage unavailable and inactive when the selected backend is unavailable", () => {
		const f = fixture("linux", "bubblewrap");
		const detectedProfiles = vi.fn(() => ["npm", "pnpm"]);
		const describe = createPermissionStatusDescriber({
			state: f.state,
			fallbackCwd: dir,
			host: hostFor("linux"),
			sessionTemp: f.sessionTemp,
			getGlobalConfig: () => f.config,
			selectBackend: () => ({ runner: "unavailable" }),
			resolveConfig: () => ({ config: f.config, projectState: "absent", runnerKind: "unavailable" }),
			detectedProfiles,
			tempExists: () => false,
		});
		const text = describe(dir, null);
		expect(text).toContain("tool storage: unavailable (backend unavailable; inactive)");
		expect(text).not.toContain("tool storage: auto");
		expect(detectedProfiles).not.toHaveBeenCalled();
	});
});
