import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	classifyDenial,
	classifyRunnerFailure,
	confine,
	SandboxUnavailableError,
} from "../../src/confine";
import { backendFor } from "../../src/backends";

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

	it("does not discover GPU devices for seatbelt", () => {
		const discoverGpuDevices = vi.fn(() => ["/dev/nvidia0"]);
		const seatbelt = confine(["true"], "read-only", "/ws", { tempRoot: TEMP,
			selected: { runner: "seatbelt", enforcement: "full" },
			hooks: { discoverGpuDevices, seatbeltExec: "/usr/bin/sbx" },
		});

		expect(discoverGpuDevices).not.toHaveBeenCalled();
		expect(seatbelt.argv).not.toContain("/dev/nvidia0");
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

;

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
