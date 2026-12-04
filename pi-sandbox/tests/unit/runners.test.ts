import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	bwrapProfileArgs,
	FENCE_EXTRA_ROOTS,
	landlockProfileArgs,
	PROCESS_EXTRA_ROOTS,
	nodeExecutableOnPath,
	resetRunnerCache,
	runnerInvocation,
	seatbeltProfileArgs,
	selectRunner,
	windowsAclAvailability,
	windowsAclRunnerArgv,
} from "../../src/runners";

const WS = "/home/u/project";
/** 会话 temp 根（spec 2026-12-02 §2）：唯一 temp 可写根，四个 runner 都按真实路径授予。 */
const TEMP = "/tmp/pi-sandbox-1000/sess-1";
const wsWrite = { mode: "workspace-write" as const, workspaceRoot: WS, tempRoot: TEMP };
const ro = { mode: "read-only" as const, workspaceRoot: WS, tempRoot: TEMP };

describe("bwrapProfileArgs", () => {
	it("read-only: ro-bind root, dev, pid namespace, die-with-parent", () => {
		expect(bwrapProfileArgs(ro)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
		]);
	});
	it("binds GPU devices immediately after the private dev mount", () => {
		const gpuDevices = ["/dev/nvidia0", "/dev/dri"];
		expect(bwrapProfileArgs({ ...ro, gpuDevices })).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/nvidia0", "/dev/nvidia0",
			"--dev-bind-try", "/dev/dri", "/dev/dri",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent",
		]);
	});
	it("workspace-write binds the session temp root and the workspace rw, verbatim", () => {
		expect(bwrapProfileArgs(wsWrite)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", WS, WS,
		]);
	});
	it("paths with spaces/quotes/backslashes pass through as single argv entries (no shell quoting)", () => {
		const weird = { mode: "workspace-write" as const, workspaceRoot: `/a b/"c"\\d`, tempRoot: TEMP };
		const args = bwrapProfileArgs(weird);
		expect(args.slice(-2)).toEqual([`/a b/"c"\\d`, `/a b/"c"\\d`]);
	});
});

describe("landlockProfileArgs", () => {
	it("read-only: ro / plus rw /dev/null", () => {
		expect(landlockProfileArgs(ro)).toEqual(["--ro", "/", "--rw", "/dev/null"]);
	});
	it("workspace-write adds the session temp root and the workspace to rw", () => {
		expect(landlockProfileArgs(wsWrite)).toEqual(["--ro", "/", "--rw", "/dev/null", "--rw", TEMP, "--rw", WS]);
	});
	it("grants GPU devices read-write in both confined modes", () => {
		const gpuDevices = ["/dev/nvidia0", "/dev/dri"];
		expect(landlockProfileArgs({ ...ro, gpuDevices })).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", "/dev/nvidia0", "--rw", "/dev/dri",
		]);
		expect(landlockProfileArgs({ ...wsWrite, gpuDevices })).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", "/dev/nvidia0", "--rw", "/dev/dri", "--rw", TEMP, "--rw", WS,
		]);
	});
});

describe("seatbeltProfileArgs", () => {
	it("read-only: deny file-write* with only the /dev/null sink", () => {
		const args = seatbeltProfileArgs(ro);
		expect(args[0]).toBe("-p");
		expect(args[1]).toContain("(version 1)");
		expect(args[1]).toContain("(allow default)");
		expect(args[1]).toContain("(deny file-write*)");
		expect(args[1]).toContain('(allow file-write* (literal "/dev/null"))');
		expect(args[1]).not.toContain("(subpath");
	});
	it("workspace-write: subpath grants from writableRoots (session temp root included), SBPL-escaped", () => {
		const policy = { mode: "workspace-write" as const, workspaceRoot: `/tmp/q"uo\\te`, tempRoot: TEMP };
		const profile = seatbeltProfileArgs(policy)[1];
		expect(profile).toContain(`(subpath "${TEMP}")`);
		// SBPL 字面量转义：\ → \\ ，" → \"
		expect(profile).toContain(`(subpath "/tmp/q\\"uo\\\\te")`);
	});
});

describe("selectRunner", () => {
	it("linux: prefers bwrap when its probe passes", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const probeLandlock = vi.fn(() => "full" as const);
		expect(selectRunner(100, { platform: "linux", probeBwrap, probeLandlock })).toEqual({ runner: "bwrap", enforcement: "full" });
		expect(probeLandlock).not.toHaveBeenCalled();
	});
	it("linux: falls back to landlock, carrying its probe verdict", () => {
		resetRunnerCache();
		expect(selectRunner(100, { platform: "linux", probeBwrap: () => false, probeLandlock: () => "partial" }))
			.toEqual({ runner: "landlock", enforcement: "partial" });
	});
	it("linux: both unusable → unavailable (fail-closed)", () => {
		resetRunnerCache();
		expect(selectRunner(100, { platform: "linux", probeBwrap: () => false, probeLandlock: () => "unusable" }))
			.toEqual({ runner: "unavailable" });
	});
	it("darwin: seatbelt selected without probing", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		expect(selectRunner(100, { platform: "darwin", probeBwrap })).toEqual({ runner: "seatbelt", enforcement: "full" });
		expect(probeBwrap).not.toHaveBeenCalled();
	});
	it("unknown platform: unavailable", () => {
		resetRunnerCache();
		// win32 不再是“未知平台”：真实前置检查依赖宿主上的 koffi / src/win32/runner.js，无法用缺省值跨平台断言；
		// win32 的可解析与不可解析两条路径见下方 "windows-acl rung"（注入 hook）。
		expect(selectRunner(100, { platform: "freebsd" })).toEqual({ runner: "unavailable" });
	});
	it("caches the verdict: a second call does not re-probe", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		selectRunner(100, { platform: "linux", probeBwrap });
		selectRunner(100, { platform: "linux", probeBwrap });
		expect(probeBwrap).toHaveBeenCalledTimes(1);
	});
});

describe("runnerInvocation", () => {
	it("landlock uses the injected launcher path", () => {
		const inv = runnerInvocation(
			{ runner: "landlock", enforcement: "full" },
			ro,
			{ launcherPath: () => "/opt/landlock-run" },
		);
		expect(inv).toEqual(["/opt/landlock-run", "--ro", "/", "--rw", "/dev/null"]);
	});
	it("seatbelt uses the injected sandbox-exec", () => {
		const inv = runnerInvocation({ runner: "seatbelt", enforcement: "full" }, ro, { seatbeltExec: "/usr/bin/sbx" });
		expect(inv[0]).toBe("/usr/bin/sbx");
		expect(inv[1]).toBe("-p");
	});
});

describe("windows-acl rung", () => {
	it("selects the windows rung as a sole candidate with partial enforcement", () => {
		resetRunnerCache();
		const runner = {
			node: "C:\\node.exe",
			runner: "C:\\pkg\\src\\win32\\runner.js",
		};
		expect(selectRunner(5000, { platform: "win32", windowsAclRung: () => runner })).toEqual({
			runner: "windows-acl",
			enforcement: "partial",
		});
	});

	it("reports unavailable when the rung cannot be resolved", () => {
		resetRunnerCache();
		expect(selectRunner(5000, { platform: "win32", windowsAclRung: () => undefined })).toEqual({ runner: "unavailable" });
	});

	it("sole candidate: never consults the functional probes (no spawn at selection time)", () => {
		resetRunnerCache();
		const probeBwrap = vi.fn(() => true);
		const probeLandlock = vi.fn(() => "full" as const);
		const hooks = {
			platform: "win32",
			windowsAclRung: () => ({ node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" }),
			probeBwrap,
			probeLandlock,
		};
		expect(selectRunner(5000, hooks)).toEqual({ runner: "windows-acl", enforcement: "partial" });
		expect(probeBwrap).not.toHaveBeenCalled();
		expect(probeLandlock).not.toHaveBeenCalled();
	});

	it("requires a runner file, a resolvable koffi, and a node executable", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-rung-"));
		const runner = join(dir, "runner.js");
		writeFileSync(runner, "// runner\n");
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: runner, koffiResolvable: () => true }))
			.toEqual({ node: "C:\\node.exe", runner });
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: runner, koffiResolvable: () => false })).toBeUndefined();
		expect(windowsAclAvailability({ nodeExecutable: undefined, windowsRunnerPath: runner, koffiResolvable: () => true })).toBeUndefined();
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: join(dir, "missing.js"), koffiResolvable: () => true })).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	});

	it.skipIf(process.versions.bun !== undefined)("keeps the Node runtime execPath ahead of the PATH fallback", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-execpath-"));
		const runner = join(dir, "runner.js");
		writeFileSync(runner, "// runner\n");
		// 真实 Node 运行时（非 bun）不需要 PATH 上的 node.exe。
		expect(windowsAclAvailability({ windowsRunnerPath: runner, koffiResolvable: () => true })).toEqual({
			node: process.execPath,
			runner,
		});
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * bun / 打包运行时的回退：候选来自共享 PATH 枚举器（win32 语义），逐项走 exists 验收，
	 * 跳过不存在的候选，首个有效候选列即停。注入 env/exists 只为不依赖宿主 PATH 与真实
	 * Windows 文件系统；生产调用不传参。
	 */
	describe("nodeExecutableOnPath", () => {
		it("checks every shared candidate with exists and stops at the first hit", () => {
			const probed: string[] = [];

			const found = nodeExecutableOnPath({
				env: { PATH: ["C:\\missing", "C:\\tools", "C:\\later"].join(";") },
				exists: (path) => {
					probed.push(path);
					return path === win32.join("C:\\tools", "node.exe");
				},
			});

			expect(found).toBe(win32.join("C:\\tools", "node.exe"));
			// node.exe 已带扩展名：每个目录一个候选，命中即停，不会再探后面的目录。
			expect(probed).toEqual([win32.join("C:\\missing", "node.exe"), win32.join("C:\\tools", "node.exe")]);
		});

		it("returns undefined after probing every candidate when none exists", () => {
			const probed: string[] = [];

			const found = nodeExecutableOnPath({
				env: { PATH: ["C:\\a", "C:\\b"].join(";") },
				exists: (path) => {
					probed.push(path);
					return false;
				},
			});

			expect(found).toBeUndefined();
			expect(probed).toEqual([win32.join("C:\\a", "node.exe"), win32.join("C:\\b", "node.exe")]);
		});
	});

	it("prefixes node/runner and pins workspace, the session temp root and mode", () => {
		const availability = { node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" };
		expect(windowsAclRunnerArgv(wsWrite, availability)).toEqual([
			"C:\\node.exe",
			"C:\\pkg\\src\\win32\\runner.js",
			"--workspace",
			WS,
			"--temp",
			TEMP,
			"--mode",
			"workspace-write",
		]);
		expect(windowsAclRunnerArgv(ro, availability).slice(-2)).toEqual(["--mode", "read-only"]);
	});

	it("runnerInvocation takes the resolved availability, falls back to the hook, and fails closed otherwise", () => {
		const availability = { node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" };
		const selected = { runner: "windows-acl" as const, enforcement: "partial" as const };
		expect(runnerInvocation(selected, ro, {}, availability)).toEqual(windowsAclRunnerArgv(ro, availability));
		expect(runnerInvocation(selected, ro, { windowsAclRung: () => availability })).toEqual(windowsAclRunnerArgv(ro, availability));
		expect(() => runnerInvocation(selected, ro, { windowsAclRung: () => undefined })).toThrowError(/windows-acl is unavailable/);
	});
});

describe("extra writable roots", () => {
	const extras = { ...wsWrite, extraRoots: ["/srv/a", "/srv/b"] };
	it("bwrap: 每个额外根一条 rw bind，仅 workspace-write", () => {
		expect(bwrapProfileArgs(extras)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", WS, WS,
			"--bind", "/srv/a", "/srv/a", "--bind", "/srv/b", "/srv/b",
		]);
		expect(bwrapProfileArgs({ ...ro, extraRoots: ["/srv/a"] })).toEqual(bwrapProfileArgs(ro));
	});
	it("landlock: 额外根追加到 rw 列表，仅 workspace-write", () => {
		expect(landlockProfileArgs(extras)).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", TEMP, "--rw", WS, "--rw", "/srv/a", "--rw", "/srv/b",
		]);
		expect(landlockProfileArgs({ ...ro, extraRoots: ["/srv/a"] })).toEqual(landlockProfileArgs(ro));
	});
	it("seatbelt: 每个额外根一条 subpath 授予", () => {
		const profile = seatbeltProfileArgs({ ...wsWrite, extraRoots: ["/srv/x"] })[1];
		expect(profile).toContain('(subpath "/srv/x")');
	});
	it("windows-acl: never emits --writable, whatever extraRoots the policy carries", () => {
		const availability = { node: "node", runner: "runner.js" };
		expect(windowsAclRunnerArgv(extras, availability)).toEqual(["node", "runner.js", "--workspace", WS, "--temp", TEMP, "--mode", "workspace-write"]);
		expect(runnerInvocation({ runner: "windows-acl", enforcement: "partial" }, extras, {}, availability)).not.toContain("--writable");
	});
	it("declares the extra-root capability per runner", () => {
		for (const kind of ["bwrap", "landlock", "seatbelt"] as const) {
			expect(PROCESS_EXTRA_ROOTS[kind]).toEqual({ toolStorage: true, configuredDirs: true });
			expect(FENCE_EXTRA_ROOTS[kind]).toEqual({ toolStorage: true, configuredDirs: true });
		}
		expect(PROCESS_EXTRA_ROOTS["windows-acl"]).toEqual({ toolStorage: false, configuredDirs: false });
		expect(FENCE_EXTRA_ROOTS["windows-acl"]).toEqual({ toolStorage: false, configuredDirs: true });
	});
});
