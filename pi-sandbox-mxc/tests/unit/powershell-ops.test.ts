import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { hostFor } from "../../src/host";
import { createSandboxPowerShellOps, POWERSHELL_UTF8_PREFIX } from "../../src/powershell-ops";

const cwd = mkdtempSync(join(tmpdir(), "sandbox-mxc-powershell-ops-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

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

const packagedPowerShellConfig = () => ({
	shell:
		"C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe",
	args: ["-NoProfile", "-NonInteractive", "-Command"],
});

const confinedSelected = { runner: "processcontainer", enforcement: "partial" } as const;
const confinedHooks = {
	nodeExecutable: "C:\\node.exe",
	runnerPath: "C:\\pkg\\mxc-runner.js",
	probePath: "C:\\pkg\\mxc-probe.js",
	runtimeVersions: { node: "26.8.0" },
	existsSync: () => true,
};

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

	it("injects the original host LOCALAPPDATA before the command for packaged PowerShell", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: packagedPowerShellConfig,
			hostLocalAppData: "C:\\Users\\test\\AppData\\Local",
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		const command = "Write-Output 'a b'";
		const originalLocalAppData = process.env.LOCALAPPDATA;
		await ops.exec(command, cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(args[args.length - 1]).toBe(
			`${POWERSHELL_UTF8_PREFIX}$env:LOCALAPPDATA = 'C:\\Users\\test\\AppData\\Local'\n${command}`,
		);
		expect(process.env.LOCALAPPDATA).toBe(originalLocalAppData);
	});

	it("reads LOCALAPPDATA from the host environment when hostLocalAppData is omitted", async () => {
		vi.stubEnv("LOCALAPPDATA", "C:\\Users\\env\\AppData\\Local");
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: packagedPowerShellConfig,
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		await ops.exec("Write-Output ok", cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(args[args.length - 1]).toContain(
			"$env:LOCALAPPDATA = 'C:\\Users\\env\\AppData\\Local'",
		);
	});

	it("escapes single quotes in the host LOCALAPPDATA path", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: packagedPowerShellConfig,
			hostLocalAppData: "C:\\Users\\O'Brien\\AppData\\Local",
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		await ops.exec("Write-Output ok", cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(args[args.length - 1]).toContain(
			"$env:LOCALAPPDATA = 'C:\\Users\\O''Brien\\AppData\\Local'",
		);
	});

	it("matches packaged PowerShell paths case-insensitively with forward slashes", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: () => ({
				shell:
					"C:/Users/test/AppData/Local/Microsoft/WindowsApps/Microsoft.PowerShell.Preview_8wekyb3d8bbwe/pwsh.exe",
				args: ["-NoProfile", "-NonInteractive", "-Command"],
			}),
			hostLocalAppData: "C:\\Users\\test\\AppData\\Local",
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		await ops.exec("Write-Output ok", cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(args[args.length - 1]).toContain("$env:LOCALAPPDATA = 'C:\\Users\\test\\AppData\\Local'");
	});

	it("matches the direct WindowsApps app-execution alias without a package directory", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: () => ({
				shell: "C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe",
				args: ["-NoProfile", "-NonInteractive", "-Command"],
			}),
			hostLocalAppData: "C:\\Users\\test\\AppData\\Local",
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		await ops.exec("Write-Output ok", cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(args[args.length - 1]).toContain("$env:LOCALAPPDATA = 'C:\\Users\\test\\AppData\\Local'");
	});

	it("does not inject for unpackaged PowerShell", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const shell = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const args = ["-NoProfile", "-NonInteractive", "-Command"];
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: () => ({ shell, args }),
			hostLocalAppData: "C:\\Users\\test\\AppData\\Local",
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		const command = "Write-Output ok";
		await ops.exec(command, cwd, { onData: () => {} });
		const [, spawnedArgs] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		expect(spawnedArgs[spawnedArgs.length - 1]).toBe(`${POWERSHELL_UTF8_PREFIX}${command}`);
		expect(spawnedArgs).not.toContainEqual(expect.stringContaining("$env:LOCALAPPDATA"));
	});

	it("does not inject for packaged PowerShell in danger-full-access mode", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const config = packagedPowerShellConfig();
		const ops = createSandboxPowerShellOps({
			mode: "danger-full-access",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: packagedPowerShellConfig,
			hostLocalAppData: "C:\\Users\\test\\AppData\\Local",
		});
		const command = "Write-Output ok";
		await ops.exec(command, cwd, { onData: () => {} });
		expect(spawnFn).toHaveBeenCalledExactlyOnceWith(
			config.shell,
			[...config.args, `${POWERSHELL_UTF8_PREFIX}${command}`],
			expect.objectContaining({ cwd, detached: false }),
		);
	});

	it("leaves the UTF-8 prefix and original argv unchanged without host LOCALAPPDATA", async () => {
		vi.stubEnv("LOCALAPPDATA", "");
		const spawnFn = vi.fn(() => closingChild());
		const config = packagedPowerShellConfig();
		const ops = createSandboxPowerShellOps({
			mode: "workspace-write",
			workspaceRoot: "C:\\work",
			tempRoot: "D:\\Temp\\session",
			host: hostFor("win32"),
			spawnFn,
			powerShellConfig: packagedPowerShellConfig,
			selected: confinedSelected,
			hooks: confinedHooks,
		});
		const command = "Write-Output ok";
		await ops.exec(command, cwd, { onData: () => {} });
		const [, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
		const separator = args.lastIndexOf("--");
		expect(args.slice(separator + 1)).toEqual([
			config.shell,
			...config.args,
			`${POWERSHELL_UTF8_PREFIX}${command}`,
		]);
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
