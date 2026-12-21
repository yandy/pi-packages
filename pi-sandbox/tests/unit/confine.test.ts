import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	assertShellAllowed,
	classifyDenial,
	classifyRunnerFailure,
	confine,
	SandboxUnavailableError,
} from "../../src/confine";
import { backendFor } from "../../src/backends";
import { UnsupportedWindowsShellError, hostFor } from "../../src/host";

const noGpuDevices = () => [] as const;
const hooks = { launcherPath: () => "/opt/landlock-run", discoverGpuDevices: noGpuDevices };
/** 会话 temp 根（spec 2026-12-02 §2）：由 confine 调用方显式传入，profile 按真实路径授予。 */
const TEMP = "/session/temp";

describe("confine", () => {
	it("bwrap: runner + profile + '--' + original argv", () => {
		const result = confine(["bash", "-c", "true"], "workspace-write", "/ws", { tempRoot: TEMP,
			selected: { runner: "bwrap", enforcement: "full" },
			hooks: { discoverGpuDevices: noGpuDevices },
		});
		expect(result.argv).toEqual([
			"bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", "/ws", "/ws",
			"--tmpfs", join("/ws", CONFIG_DIR_NAME), "--remount-ro", join("/ws", CONFIG_DIR_NAME),
			"--", "bash", "-c", "true",
		]);
		expect(result.denialSignatures).toEqual(["read-only file system"]);
		expect(result.runnerFailureRules).toEqual(backendFor("bwrap").failureRules);
	});
	it("bwrap: an unsafe protected-path symlink becomes SandboxUnavailableError before spawn", () => {
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "confine-pi-symlink-")));
		const target = join(dir, "target");
		mkdirSync(target);
		symlinkSync(target, join(dir, CONFIG_DIR_NAME), "dir");
		try {
			expect(() => confine(["true"], "workspace-write", dir, {
				tempRoot: TEMP,
				selected: { runner: "bwrap", enforcement: "full" },
				hooks: { discoverGpuDevices: noGpuDevices },
			})).toThrow(SandboxUnavailableError);
			expect(() => confine(["true"], "workspace-write", dir, {
				tempRoot: TEMP,
				selected: { runner: "bwrap", enforcement: "full" },
				hooks: { discoverGpuDevices: noGpuDevices },
			})).toThrow(/symlink or cannot be inspected/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("landlock: injected launcher path, per-backend dialect (no cross-backend union)", () => {
		const result = confine(["true"], "read-only", "/ws", { tempRoot: TEMP,
			selected: { runner: "landlock", enforcement: "partial" },
			hooks,
		});
		expect(result.argv[0]).toBe("/opt/landlock-run");
		expect(result.enforcement).toBe("partial");
		expect(result.denialSignatures).toEqual(["permission denied"]);
	});
	it("unavailable runner throws SandboxUnavailableError (fail-closed, argv never spawned)", () => {
		expect(() => confine(["true"], "read-only", "/ws", { tempRoot: TEMP, selected: { runner: "unavailable" } }))
			.toThrow(SandboxUnavailableError);
		expect(() => confine(["true"], "read-only", "/ws", { tempRoot: TEMP, selected: { runner: "unavailable" } }))
			.toThrow(/SANDBOX_UNAVAILABLE/);
	});
	it("discovers bwrap GPU devices afresh for every invocation", () => {
		const discoverGpuDevices = vi.fn()
			.mockReturnValueOnce(["/dev/nvidia0"])
			.mockReturnValueOnce(["/dev/dri"]);
		const opts = {
			tempRoot: TEMP,
			selected: { runner: "bwrap" as const, enforcement: "full" as const },
			hooks: { discoverGpuDevices },
		};
		const first = confine(["true"], "read-only", "/ws", opts);
		const second = confine(["true"], "read-only", "/ws", opts);

		expect(discoverGpuDevices).toHaveBeenCalledTimes(2);
		expect(first.argv).toEqual([
			"bwrap", "--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/nvidia0", "/dev/nvidia0",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true",
		]);
		expect(second.argv).toEqual([
			"bwrap", "--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/dri", "/dev/dri",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true",
		]);
	});

	it("passes the same discovered devices to landlock", () => {
		const result = confine(["true"], "read-only", "/ws", { tempRoot: TEMP,
			selected: { runner: "landlock", enforcement: "full" },
			hooks: { launcherPath: () => "/opt/landlock-run", discoverGpuDevices: () => ["/dev/nvidia0"] },
		});

		expect(result.argv).toEqual([
			"/opt/landlock-run", "--ro", "/", "--rw", "/dev/null", "--rw", "/dev/nvidia0", "--", "true",
		]);
	});

	it("does not discover GPU devices for seatbelt or windows-acl", () => {
		const discoverGpuDevices = vi.fn(() => ["/dev/nvidia0"]);
		const seatbelt = confine(["true"], "read-only", "/ws", { tempRoot: TEMP,
			selected: { runner: "seatbelt", enforcement: "full" },
			hooks: { discoverGpuDevices, seatbeltExec: "/usr/bin/sbx" },
		});
		const windows = confine(["true"], "read-only", "C:\\work\\demo", { tempRoot: TEMP,
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: {
				discoverGpuDevices,
				windowsAclRung: () => ({ node: "C:\\node.exe", runner: "C:\\runner.js" }),
			},
		});

		expect(discoverGpuDevices).not.toHaveBeenCalled();
		expect(seatbelt.argv).not.toContain("/dev/nvidia0");
		expect(windows.argv).not.toContain("/dev/nvidia0");
	});
});

describe("classifyRunnerFailure", () => {
	const rules = backendFor("landlock").failureRules;
	it("exit 125 + fatal landlock-run line → matched line", () => {
		expect(classifyRunnerFailure(125, "landlock-run: ruleset creation failed: EOPNOTSUPP", rules))
			.toBe("landlock-run: ruleset creation failed: EOPNOTSUPP");
	});
	it("wrong exit code → no match even with the fatal signature", () => {
		expect(classifyRunnerFailure(1, "landlock-run: something", rules)).toBeUndefined();
	});
	it("the informational partial-enforcement line alone is NOT a failure (整行相等剔除先于 fatal 匹配)", () => {
		expect(classifyRunnerFailure(125, "landlock-run: partial enforcement (older Landlock ABI)", rules)).toBeUndefined();
	});
	it("informational line removed, fatal line on another row still matches", () => {
		const stderr = "landlock-run: partial enforcement (older Landlock ABI)\nlandlock-run: fatal boom";
		expect(classifyRunnerFailure(125, stderr, rules)).toBe("landlock-run: fatal boom");
	});
	it("exit 0 or null → never a runner failure", () => {
		expect(classifyRunnerFailure(0, "landlock-run: x", rules)).toBeUndefined();
		expect(classifyRunnerFailure(null, "landlock-run: x", rules)).toBeUndefined();
	});
	it("bwrap rule has no exit gate: any nonzero exit with 'bwrap: ' matches", () => {
		expect(classifyRunnerFailure(1, "bwrap: Can't mount proc", backendFor("bwrap").failureRules)).toContain("bwrap: ");
	});
});

describe("windows-acl dialect", () => {
	it("classifies the four Windows denial dialects case-insensitively", () => {
		const signatures = backendFor("windows-acl").denialSignatures;
		expect(signatures).toEqual(["access is denied", "access to the path", "permission denied", "operation not permitted"]);
		for (const text of [
			"Access is denied.",
			"Access to the path 'C:\\other\\x.txt' is denied.",
			"rm: cannot remove '/c/tmp/x': Permission denied",
			"EPERM: operation not permitted, unlink 'C:\\x'",
		]) {
			expect(classifyDenial(1, text, signatures)).toBe(true);
		}
		expect(classifyDenial(1, "command not found", signatures)).toBe(false);
		expect(classifyDenial(0, "Access is denied.", signatures)).toBe(false);
	});

	it("treats exit 127 plus the runner signature as a runner failure (and nothing else)", () => {
		const rules = backendFor("windows-acl").failureRules;
		expect(classifyRunnerFailure(127, "windows-acl-run: --temp is not an existing directory: C:\\nope", rules)).toMatch(/--temp is not an existing directory/);
		// 已知取舍：受限命令自身 exit 127 且恰好打印签名也会命中（Review Focus #3）
		expect(classifyRunnerFailure(127, "windows-acl-run: Access is denied.", rules)).toBeDefined();
		// 但 exit 非 127 时绝不判为 runner 失败（命令真的跑过）
		expect(classifyRunnerFailure(1, "windows-acl-run: Access is denied.", rules)).toBeUndefined();
		expect(classifyRunnerFailure(127, "Access is denied.", rules)).toBeUndefined();
	});

	it("wraps the win32 runner argv with the resolved rung", () => {
		const confined = confine(["pwsh.exe", "-Command", "echo hi"], "workspace-write", "C:\\work\\demo", { tempRoot: TEMP,
			hooks: {
				platform: "win32",
				windowsMxcRung: () => undefined,
				windowsAclRung: () => ({ node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" }),
			},
		});
		expect(confined.argv.slice(0, 4)).toEqual(["C:\\node.exe", "C:\\pkg\\src\\win32\\runner.js", "--workspace", "C:\\work\\demo"]);
		expect(confined.argv[confined.argv.indexOf("--temp") + 1]).toBe(TEMP);
		expect(confined.argv).toContain("--mode");
		expect(confined.argv.slice(-4)).toEqual(["--", "pwsh.exe", "-Command", "echo hi"]);
		expect(confined.enforcement).toBe("partial");
		// 显式字面量：锁定方言内容与顺序，以及 127 exit 门控（不能只跟导出表互等，否则缺键时 undefined===undefined 假阳性）
		expect(confined.denialSignatures).toEqual(["access is denied", "access to the path", "permission denied", "operation not permitted"]);
		expect(confined.runnerFailureRules).toEqual([{ allowedExitCodes: [127], fatalSignatures: ["windows-acl-run: "] }]);
		expect(confined.denialSignatures).toEqual(backendFor("windows-acl").denialSignatures);
		expect(confined.runnerFailureRules).toEqual(backendFor("windows-acl").failureRules);
	});

	it("resolves the rung exactly once and never consults it a second time", () => {
		let rungCalls = 0;
		const confined = confine(["true"], "read-only", "C:\\work\\demo", { tempRoot: TEMP,
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: {
				// 第二次解析才失败：确认 confine 只解析一次，argv 前缀沿用首次解析的结论
				windowsAclRung: () => {
					rungCalls += 1;
					return rungCalls === 1 ? { node: "C:\\node.exe", runner: "C:\\runner.js" } : undefined;
				},
			},
		});
		expect(rungCalls).toBe(1);
		expect(confined.argv.slice(0, 2)).toEqual(["C:\\node.exe", "C:\\runner.js"]);
	});

	it("fails closed when the win32 rung cannot be resolved", () => {
		// 显式让 MXC rung 不可用，使无 selected 的选型确定性落到 ACL，不依赖真机是否具备 MXC。
		expect(() => confine(["pwsh.exe", "-Command", "echo hi"], "workspace-write", "C:\\work\\demo", { tempRoot: TEMP,
			hooks: { platform: "win32", windowsMxcRung: () => undefined, windowsAclRung: () => undefined },
		})).toThrowError(/SANDBOX_UNAVAILABLE/);
		// 显式注入 selected：不依赖缓存与 selectRunner 路径，确定性地锁定错误类型与 detail
		expect(() => confine(["pwsh.exe", "-Command", "echo hi"], "workspace-write", "C:\\work\\demo", { tempRoot: TEMP,
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: { windowsAclRung: () => undefined },
		})).toThrowError(SandboxUnavailableError);
		expect(() => confine(["pwsh.exe", "-Command", "echo hi"], "workspace-write", "C:\\work\\demo", { tempRoot: TEMP,
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: { windowsAclRung: () => undefined },
		})).toThrowError(/win32 runner is not resolvable/);
	});

	it("documents the bash refusal without a defaultTools snippet", () => {
		// win32 工具接线：`defaultTools` 去不掉扩展注册的工具，也不再需要配置——文案只给有效指引：
		// 用 powershell、bash 保持 fail-closed、danger-full-access 是唯一显式逃生门。
		const error = new UnsupportedWindowsShellError("bash");
		expect(error.message).toContain('[sandbox: bash is not supported on Windows]');
		expect(error.message).toContain("the command was NOT executed");
		expect(error.message).toContain("powershell tool only");
		expect(error.message).toContain("fail-closed");
		expect(error.message).toContain(
			"pi-sandbox confines Windows commands through the powershell tool only; use the powershell tool instead of bash — the command was NOT executed.",
		);
		expect(error.message).toContain("danger-full-access");
		expect(error.message).not.toContain("-bash");
		expect(error.message).not.toContain("defaultTools");
	});

	it("refuses bash on win32 confined modes and nothing else", () => {
		expect(() => assertShellAllowed("bash", hostFor("win32"), "workspace-write")).toThrowError(UnsupportedWindowsShellError);
		expect(() => assertShellAllowed("bash", hostFor("win32"), "read-only")).toThrowError(UnsupportedWindowsShellError);
		expect(() => assertShellAllowed("bash", hostFor("win32"), "danger-full-access")).not.toThrow();
		expect(() => assertShellAllowed("bash", hostFor("linux"), "workspace-write")).not.toThrow();
		expect(() => assertShellAllowed("powershell", hostFor("win32"), "read-only")).not.toThrow();
	});
});

describe("windows-mxc protected-root fallback gate", () => {
	const rung = { node: "C:\\node.exe", runner: "C:\\mxc-runner.js", probe: "C:\\mxc-probe.js" };
	const opts = {
		tempRoot: TEMP,
		selected: { runner: "windows-mxc" as const, enforcement: "partial" as const },
		hooks: { windowsMxcRung: () => rung },
	};

	it("passes --no-acl-fallback whenever the workspace-write call has a protected root", () => {
		const confined = confine(["true"], "workspace-write", "C:\\work\\demo", opts);
		expect(confined.argv).toContain("--protected");
		expect(confined.argv).toContain("--no-acl-fallback");
		const index = confined.argv.indexOf("--probe-timeout");
		expect(confined.argv.slice(index, index + 2)).toEqual(["--probe-timeout", "5000"]);
	});

	it("forwards this call's probe timeout to the request-probe helper", () => {
		const confined = confine(["true"], "read-only", "C:\\work\\demo", { ...opts, probeTimeoutMs: 1234 });
		const index = confined.argv.indexOf("--probe-timeout");
		expect(confined.argv.slice(index, index + 2)).toEqual(["--probe-timeout", "1234"]);
	});

	it("restores configured --writable roots for the ACL process backend", () => {
		const acl = confine(["true"], "workspace-write", "C:\\work\\demo", {
			tempRoot: TEMP,
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: { windowsAclRung: () => ({ node: "C:\\node.exe", runner: "C:\\acl-runner.js" }) },
			extraRoots: ["D:\\extra"],
		});
		expect(acl.argv).toContain("--writable");
		expect(acl.argv).toContain("D:\\extra");
	});
});

describe("classifyDenial", () => {
	it("case-insensitive substring match on nonzero exit", () => {
		expect(classifyDenial(1, "touch: cannot touch '/etc/x': Read-only file system", ["read-only file system"])).toBe(true);
	});
	it("exit 0 or null → false", () => {
		expect(classifyDenial(0, "Read-only file system", ["read-only file system"])).toBe(false);
		expect(classifyDenial(null, "Read-only file system", ["read-only file system"])).toBe(false);
	});
	it("no signature present → false", () => {
		expect(classifyDenial(1, "command not found", ["read-only file system"])).toBe(false);
	});
});
