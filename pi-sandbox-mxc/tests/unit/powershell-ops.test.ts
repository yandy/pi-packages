import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { hostFor } from "../../src/host";
import { createSandboxPowerShellOps, POWERSHELL_UTF8_PREFIX } from "../../src/powershell-ops";

const cwd = mkdtempSync(join(tmpdir(), "sandbox-mxc-powershell-ops-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function closingChild() {
	const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	queueMicrotask(() => child.emit("close", 0));
	return child as unknown as ChildProcess;
}

const powerShellConfig = () => ({
	shell: "pwsh.exe",
	args: ["-NoProfile", "-NonInteractive", "-Command"],
});

describe("createSandboxPowerShellOps", () => {
	it("preserves host shell argv and prefixes only the command with UTF-8 setup", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig,
		});
		const command = "Write-Output 'a b'";
		await ops.exec(command, cwd, { onData: () => {} });
		expect(spawnFn).toHaveBeenCalledExactlyOnceWith(
			"pwsh.exe",
			["-NoProfile", "-NonInteractive", "-Command", `${POWERSHELL_UTF8_PREFIX}${command}`],
			expect.objectContaining({ cwd, detached: false }),
		);
	});

	it("places the unchanged PowerShell argv after the MXC helper separator", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig,
			selected: { runner: "processcontainer", enforcement: "partial" },
			hooks: {
				nodeExecutable: "C:\\node.exe",
				runnerPath: "C:\\pkg\\mxc-runner.js",
				probePath: "C:\\pkg\\mxc-probe.js",
				runtimeVersions: { node: "26.8.0" },
				existsSync: () => true,
			},
		});
		await ops.exec("Write-Output \"a b\"", cwd, { onData: () => {} });
		const [program, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(program).toBe("C:\\node.exe");
		expect(args.slice(0, 4)).toEqual(["C:\\pkg\\mxc-runner.js", "--backend", "processcontainer", "--workspace"]);
		const separator = args.lastIndexOf("--");
		expect(args.slice(separator + 1)).toEqual([
			"pwsh.exe",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`${POWERSHELL_UTF8_PREFIX}Write-Output \"a b\"`,
		]);
		expect(args).not.toContain("--timeout");
	});

	it("uses PowerShell wording for a missing cwd and never spawns", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const missing = join(cwd, "missing");
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: cwd,
			tempRoot: join(cwd, "temp"),
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig,
		});
		await expect(ops.exec("echo no", missing, { onData: () => {} })).rejects.toThrow(
			`Working directory does not exist: ${missing}\nCannot execute PowerShell commands.`,
		);
		expect(spawnFn).not.toHaveBeenCalled();
	});
});
