import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createSandboxPowerShellOps, POWERSHELL_UTF8_PREFIX } from "../../src/powershell-ops";
import { hostFor } from "../../src/host";

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid: number; kill: () => void };

/** 假 spawn：只实现 ops 用到的表面。 */
function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 1;
	child.kill = () => {};
	return child;
}

/**
 * close 必须在 microtask 里发：ops 在 spawnFn 返回之后才挂 close/stderr 监听，
 * 同步 emit 会被 EventEmitter 丢弃（stderr 与 close 同 tick 时先 data 再 close，stderrTail 才是新的）。
 */
function closeLater(child: FakeChild, code: number): void {
	queueMicrotask(() => child.emit("close", code));
}

/** M4：exec 会先预检 cwd 存在性——测试用的 cwd 必须是真实目录（workspaceRoot 仍可用虚构路径）。 */
const cwd = mkdtempSync(join(tmpdir(), "powershell-ops-cwd-"));
/** 会话 temp 根（spec 2026-12-02 §5）：--temp 与子进程 env 的 TMPDIR/TMP/TEMP 都指向它。 */
const WIN_TEMP = "C:\\session\\temp";
const missingCwd = join(tmpdir(), "pi-sandbox-powershell-missing-dir");

afterAll(() => {
	rmSync(cwd, { recursive: true, force: true });
});

afterEach(() => {
	vi.doUnmock("@earendil-works/pi-coding-agent");
	vi.resetModules();
});

describe("powershell sandbox ops", () => {
	it("wraps the command in the pwsh argv with the UTF-8 prefix", async () => {
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			powerShellConfig: () => ({
				shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
				args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"],
			}),
		});
		const chunks: Buffer[] = [];
		await ops.exec("Write-Output 'hi'", cwd, { onData: (b) => chunks.push(b) });
		const [program, argv] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(program).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
		expect(argv.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
		expect(argv[5]).toBe(`${POWERSHELL_UTF8_PREFIX}Write-Output 'hi'`);
		expect(POWERSHELL_UTF8_PREFIX).toContain("[Console]::OutputEncoding");
	});

	// spec 2026-12-02 §5：pwsh 与 bash 同路径，三档模式一致。
	it("points TMPDIR/TMP/TEMP at the session temp root under danger-full-access", async () => {
		vi.stubEnv("TEMP", "C:\\host\\temp");
		vi.stubEnv("TMP", "C:\\host\\tmp");
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			powerShellConfig: () => ({ shell: "pwsh.exe", args: ["-Command"] }),
		});
		await ops.exec("Write-Output 'hi'", cwd, { onData: () => {} });
		const options = (spawnFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2];
		expect(options.env).toMatchObject({ TMPDIR: WIN_TEMP, TMP: WIN_TEMP, TEMP: WIN_TEMP });
	});

	it("confines the command under the win32 rung in workspace-write", async () => {
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			powerShellConfig: () => ({ shell: "pwsh.exe", args: ["-Command"] }),
			hooks: {
				platform: "win32",
				windowsMxcRung: () => undefined,
				windowsAclRung: () => ({ node: "C:\\node.exe", runner: "runner.js" }),
			},
		});
		await ops.exec("echo hi", cwd, { onData: () => {} });
		const [program, argv] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(program).toBe("C:\\node.exe");
		expect(argv.slice(0, 2)).toEqual(["runner.js", "--workspace"]);
		expect(argv[argv.indexOf("--temp") + 1]).toBe(WIN_TEMP);
		expect(argv).not.toContain("os.tmpdir()");
		// UTF-8 前缀必须落在命令串上（`--` 之后的最后一个 pwsh argv），而不是可执行文件上
		expect(argv.at(-1)).toBe(`${POWERSHELL_UTF8_PREFIX}echo hi`);
		expect(argv.at(-2)).toBe("-Command");
	});

	it("records a denial through the shared ledger callback", async () => {
		const onDenial = vi.fn();
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			queueMicrotask(() => {
				child.stderr.emit("data", Buffer.from("Set-Content: Access is denied."));
				child.emit("close", 1);
			});
			return child as unknown as ChildProcess;
		});
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			onDenial,
			powerShellConfig: () => ({ shell: "pwsh.exe", args: ["-Command"] }),
			hooks: {
				platform: "win32",
				windowsMxcRung: () => undefined,
				windowsAclRung: () => ({ node: "C:\\node.exe", runner: "runner.js" }),
			},
		});
		const chunks: Buffer[] = [];
		await ops.exec("Set-Content C:\\other\\x hi", cwd, { onData: (b) => chunks.push(b) });
		expect(onDenial).toHaveBeenCalledTimes(1);
		expect(chunks.map((c) => c.toString()).join("")).toContain("[sandbox: file access denied");
	});

	it("reports a PowerShell-specific message when cwd does not exist (never bash's)", async () => {
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			powerShellConfig: () => ({ shell: "pwsh.exe", args: ["-Command"] }),
		});
		await expect(ops.exec("echo hi", missingCwd, { onData: () => {} })).rejects.toThrow(
			`Working directory does not exist: ${missingCwd}\nCannot execute PowerShell commands.`,
		);
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("resolves the host config per exec (host config can change between calls)", async () => {
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const powerShellConfig = vi.fn()
			.mockReturnValueOnce({ shell: "pwsh-a.exe", args: ["-Command"] })
			.mockReturnValueOnce({ shell: "pwsh-b.exe", args: ["-Command"] });
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
			powerShellConfig,
		});
		await ops.exec("first", cwd, { onData: () => {} });
		await ops.exec("second", cwd, { onData: () => {} });
		expect(powerShellConfig).toHaveBeenCalledTimes(2);
		expect(spawnFn.mock.calls[0]?.[0]).toBe("pwsh-a.exe");
		expect(spawnFn.mock.calls[1]?.[0]).toBe("pwsh-b.exe");
	});

	it("uses the host's getPowerShellConfig when no config is injected", async () => {
		const hostConfig = vi.fn()
			.mockReturnValueOnce({ shell: "host-pwsh-a.exe", args: ["-Command"] })
			.mockReturnValueOnce({ shell: "host-pwsh-b.exe", args: ["-Command"] });
		vi.doMock("@earendil-works/pi-coding-agent", () => ({ getPowerShellConfig: hostConfig }));
		vi.resetModules();
		const fresh = await import("../../src/powershell-ops");
		const spawnFn = vi.fn(() => {
			const child = fakeChild();
			closeLater(child, 0);
			return child as unknown as ChildProcess;
		});
		const ops = fresh.createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\ws",
			tempRoot: WIN_TEMP,
			host: hostFor("win32"),
			spawnFn: spawnFn as never,
		});
		await ops.exec("first", cwd, { onData: () => {} });
		await ops.exec("second", cwd, { onData: () => {} });
		expect(hostConfig).toHaveBeenCalledTimes(2); // 每 exec 解析一次
		expect(spawnFn.mock.calls[0]?.[0]).toBe("host-pwsh-a.exe");
		expect(spawnFn.mock.calls[1]?.[0]).toBe("host-pwsh-b.exe");
	});

});
