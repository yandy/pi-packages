import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MXC_PROBE_ENTRY, MXC_RUNNER_ENTRY } from "../fixtures/mxc-entry";

const TEST_TIMEOUT = 90_000;
const PROBE_TIMEOUT = 20_000;
const SYSTEM_ROOT = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
const SYSTEM_DRIVE = process.env.SystemDrive ?? process.env.SYSTEMDRIVE ?? "C:";
const SYSTEM_32 = join(SYSTEM_ROOT, "System32");
const POWERSHELL = join(SYSTEM_32, "WindowsPowerShell", "v1.0", "powershell.exe");

interface Capability {
	available: boolean;
	reason: string;
}

interface ProbeReport {
	available?: boolean;
	backend?: string;
	platformSupported?: boolean;
	backendAvailable?: boolean;
	tier?: string;
	denyPaths?: boolean;
	detail?: string;
}

/** Only executable locations and isolated per-test directories enter the workload environment. */
function isolatedEnvironment(root: string, sessionTemp: string): Record<string, string> {
	const home = join(sessionTemp, "home");
	const localAppData = join(sessionTemp, "local-app-data");
	const appData = join(sessionTemp, "app-data");
	const agentDir = join(sessionTemp, "agent");
	for (const directory of [home, localAppData, appData, agentDir]) mkdirSync(directory, { recursive: true });
	return {
		APPDATA: appData,
		COMSPEC: join(SYSTEM_32, "cmd.exe"),
		HOME: home,
		LOCALAPPDATA: localAppData,
		PATH: [dirname(process.execPath), SYSTEM_32, dirname(POWERSHELL)].join(";"),
		PATHEXT: ".COM;.EXE;.BAT;.CMD",
		PI_CODING_AGENT_DIR: agentDir,
		PSMODULEPATH: join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "Modules"),
		SANDBOX_MXC_E2E: "1",
		SYSTEMDRIVE: SYSTEM_DRIVE,
		SYSTEMROOT: SYSTEM_ROOT,
		TEMP: sessionTemp,
		TMP: sessionTemp,
		TMPDIR: sessionTemp,
		USERPROFILE: home,
	};
}

function probeProcessContainer(): Capability {
	const root = mkdtempSync(join(tmpdir(), "sandbox-mxc-capability-"));
	try {
		const result = spawnSync(process.execPath, [MXC_PROBE_ENTRY, "--backend", "processcontainer"], {
			cwd: root,
			encoding: "utf8",
			env: isolatedEnvironment(root, root),
			timeout: PROBE_TIMEOUT,
			windowsHide: true,
		});
		if (result.error !== undefined) return { available: false, reason: `host probe failed: ${result.error.message}` };
		if (result.status !== 0) return { available: false, reason: `host probe exited ${String(result.status)}` };
		let report: ProbeReport;
		try {
			report = JSON.parse(result.stdout) as ProbeReport;
		} catch {
			return { available: false, reason: "host probe returned malformed JSON" };
		}
		const available = report.available === true
			&& report.backend === "processcontainer"
			&& report.platformSupported === true
			&& report.backendAvailable === true
			&& report.tier === "base-container"
			&& report.denyPaths === true;
		return {
			available,
			reason: available
				? "PSEC base-container and deny-path support confirmed"
				: `required PSEC/base-container/deny-path capability unavailable (${result.stdout.trim()})`,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function probeJunctionSupport(): Capability {
	const root = mkdtempSync(join(tmpdir(), "sandbox-mxc-junction-capability-"));
	try {
		const target = join(root, "target");
		mkdirSync(target);
		symlinkSync(target, join(root, "junction"), "junction");
		return { available: true, reason: "directory junction creation requires no extra privilege" };
	} catch (error) {
		return { available: false, reason: `directory junction creation unavailable: ${String(error)}` };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const MXC = probeProcessContainer();
const JUNCTION = probeJunctionSupport();
if (!MXC.available) console.warn(`SKIP real Windows ProcessContainer acceptance: ${MXC.reason}`);
if (!JUNCTION.available) console.warn(`SKIP real Windows ProcessContainer junction acceptance: ${JUNCTION.reason}`);

let root = "";
let workspace = "";
let sessionTemp = "";
let extra = "";
let outside = "";
let protectedRoot = "";
let environment: Record<string, string> = {};
const activeHelpers = new Set<ChildProcess>();

interface ProcessIdentity {
	pid: number;
	nonce: string;
	/** Exact FILETIME-derived ticks used to validate the open handle. */
	creationTicks: string;
	/** CIM ticks used only for fresh process-list identity checks. */
	cimCreationTicks: string;
	executablePath: string;
}

interface ProcessRecord {
	processId: number;
	creationTicks: string;
	handleCreationTicks: string;
	commandLine: string;
	executablePath: string;
}

const activeWorkloadIdentities = new Set<ProcessIdentity>();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sandbox-mxc-win32-e2e-"));
	workspace = join(root, "workspace");
	sessionTemp = join(root, "session-temp");
	extra = join(root, "extra");
	outside = join(root, "outside");
	protectedRoot = join(workspace, ".pi");
	for (const directory of [workspace, sessionTemp, extra, outside]) mkdirSync(directory, { recursive: true });
	environment = isolatedEnvironment(root, sessionTemp);
});

function runIdentityPowerShell(script: string, extraEnv: Record<string, string>, input?: string): string {
	const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
		encoding: "utf8",
		env: {
			PATH: [SYSTEM_32, dirname(POWERSHELL)].join(";"),
			PSMODULEPATH: join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "Modules"),
			SYSTEMROOT: SYSTEM_ROOT,
			...extraEnv,
		},
		input,
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(`process identity PowerShell failed: ${result.error?.message ?? result.stderr}`);
	}
	return result.stdout.trim();
}

/** CIM command-line + creation time identify the original process; a bare PID never does. */
function queryProcesses(pids: readonly number[]): ProcessRecord[] {
	if (pids.length === 0) return [];
	const output = runIdentityPowerShell(`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MxcE2eQueryNative {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
"@
$wanted = $env:MXC_E2E_QUERY_PIDS.Split(",") | ForEach-Object { [int]$_ }
$records = foreach ($targetProcessId in $wanted) {
  $item = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $targetProcessId"
  if ($null -ne $item) {
    $handleTicks = ""
    $queryHandle = [MxcE2eQueryNative]::OpenProcess(0x1000, $false, $targetProcessId)
    if ($queryHandle -ne [IntPtr]::Zero) {
      try {
        $creation = 0L; $exit = 0L; $kernel = 0L; $user = 0L
        if ([MxcE2eQueryNative]::GetProcessTimes($queryHandle, [ref]$creation, [ref]$exit, [ref]$kernel, [ref]$user)) {
          $handleTicks = [DateTime]::FromFileTimeUtc($creation).Ticks.ToString()
        }
      } finally {
        [void][MxcE2eQueryNative]::CloseHandle($queryHandle)
      }
    }
    [PSCustomObject]@{
      processId = [int]$item.ProcessId
      creationTicks = ([DateTimeOffset]$item.CreationDate).UtcDateTime.Ticks.ToString()
      handleCreationTicks = $handleTicks
      commandLine = [string]$item.CommandLine
      executablePath = [string]$item.ExecutablePath
    }
  }
}
ConvertTo-Json -InputObject @($records) -Compress
`, { MXC_E2E_QUERY_PIDS: pids.join(",") });
	const parsed = JSON.parse(output) as ProcessRecord[];
	expect(Array.isArray(parsed)).toBe(true);
	return parsed;
}

function isOriginalProcess(identity: ProcessIdentity, record: ProcessRecord | undefined): boolean {
	return record !== undefined
		&& record.creationTicks === identity.cimCreationTicks
		&& record.commandLine.includes(identity.nonce)
		&& record.executablePath.toLowerCase() === identity.executablePath.toLowerCase();
}

function captureWorkloadIdentities(pids: readonly number[], nonce: string): ProcessIdentity[] {
	const records = queryProcesses(pids);
	return pids.map((pid) => {
		const record = records.find((candidate) => candidate.processId === pid);
		expect(record, `CIM identity for workload pid ${pid}`).toBeDefined();
		expect(record?.commandLine).toContain(nonce);
		expect(record?.executablePath.toLowerCase()).toBe(process.execPath.toLowerCase());
		expect(record?.creationTicks).toMatch(/^\d+$/u);
		expect(record?.handleCreationTicks).toMatch(/^\d+$/u);
		return {
			pid,
			nonce,
			creationTicks: record?.handleCreationTicks ?? "",
			cimCreationTicks: record?.creationTicks ?? "",
			executablePath: record?.executablePath ?? "",
		};
	});
}

function originalProcessStates(identities: readonly ProcessIdentity[]): boolean[] {
	const records = queryProcesses(identities.map((identity) => identity.pid));
	return identities.map((identity) => isOriginalProcess(
		identity,
		records.find((candidate) => candidate.processId === identity.pid),
	));
}

/**
 * Fail-safe cleanup without taskkill: OpenProcess may resolve a reused PID, so creation time is
 * checked again on that exact handle before TerminateProcess. A mismatch is never signalled.
 */
function terminateVerifiedWorkloads(identities: readonly ProcessIdentity[]): string[] {
	if (identities.length === 0) return [];
	const output = runIdentityPowerShell(`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MxcE2eProcessNative {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
"@
$identities = [Console]::In.ReadToEnd() | ConvertFrom-Json
$results = foreach ($identity in $identities) {
  $status = "unverified"
  $detail = ""
  $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($identity.pid)"
  if ($null -eq $current) {
    $status = "exited"
  } else {
    $currentTicks = ([DateTimeOffset]$current.CreationDate).UtcDateTime.Ticks
    $identityMatches = ($currentTicks -eq [long]$identity.cimCreationTicks) -and ([string]$current.CommandLine).Contains([string]$identity.nonce) -and ([string]$current.ExecutablePath -ieq [string]$identity.executablePath)
    if (-not $identityMatches) {
      $status = "identity-mismatch"
    } else {
      $handle = [MxcE2eProcessNative]::OpenProcess(0x1001, $false, [int]$identity.pid)
      if ($handle -eq [IntPtr]::Zero) {
        $status = "open-failed"
        $detail = [Runtime.InteropServices.Marshal]::GetLastWin32Error().ToString()
      } else {
        try {
          $creation = 0L; $exit = 0L; $kernel = 0L; $user = 0L
          if (-not [MxcE2eProcessNative]::GetProcessTimes($handle, [ref]$creation, [ref]$exit, [ref]$kernel, [ref]$user)) {
            $status = "query-handle-failed"
            $detail = [Runtime.InteropServices.Marshal]::GetLastWin32Error().ToString()
          } elseif ([DateTime]::FromFileTimeUtc($creation).Ticks -ne [long]$identity.creationTicks) {
            $status = "identity-mismatch"
          } elseif ([MxcE2eProcessNative]::TerminateProcess($handle, 1)) {
            $status = "terminated"
          } else {
            $status = "terminate-failed"
            $detail = [Runtime.InteropServices.Marshal]::GetLastWin32Error().ToString()
          }
        } finally {
          [void][MxcE2eProcessNative]::CloseHandle($handle)
        }
      }
    }
  }
  [PSCustomObject]@{ processId = [int]$identity.pid; status = $status; detail = $detail }
}
ConvertTo-Json -InputObject @($results) -Compress
`, {}, JSON.stringify(identities));
	const results = JSON.parse(output) as { processId: number; status: string; detail: string }[];
	const failures: string[] = [];
	for (const result of results) {
		if (["exited", "identity-mismatch", "terminated"].includes(result.status)) continue;
		const identity = identities.find((candidate) => candidate.pid === result.processId);
		const stillOriginal = identity !== undefined && originalProcessStates([identity])[0] === true;
		if (stillOriginal || !["open-failed", "query-handle-failed", "terminate-failed"].includes(result.status)) {
			failures.push(`pid ${result.processId}: ${result.status} (${result.detail}); no unverified PID was killed`);
		}
	}
	return failures;
}

async function waitForChildExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error(`helper pid ${String(child.pid)} did not exit within ${timeoutMs}ms`));
		}, timeoutMs);
		const done = () => {
			cleanup();
			resolve();
		};
		const failed = (error: Error) => {
			cleanup();
			reject(error);
		};
		const cleanup = () => {
			clearTimeout(timer);
			child.off("exit", done);
			child.off("error", failed);
		};
		child.once("exit", done);
		child.once("error", failed);
	});
}

afterEach(async () => {
	for (const child of activeHelpers) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await waitForChildExit(child).catch(() => undefined);
	}
	activeHelpers.clear();
	const cleanupFailures = terminateVerifiedWorkloads([...activeWorkloadIdentities]);
	activeWorkloadIdentities.clear();
	if (root.length > 0) rmSync(root, { recursive: true, force: true });
	expect(cleanupFailures, "safe workload cleanup without killing reused PIDs").toEqual([]);
});

interface RunOptions {
	writables?: string[];
	protected?: boolean;
}

function runnerArguments(command: string[], options: RunOptions): string[] {
	const args = [
		MXC_RUNNER_ENTRY,
		"--backend", "processcontainer",
		"--workspace", workspace,
		"--temp", sessionTemp,
		"--mode", "workspace-write",
		"--probe-timeout", "15000",
	];
	for (const directory of options.writables ?? []) args.push("--writable", directory);
	if (options.protected === true) {
		const canonical = existsSync(protectedRoot) ? realpathSync.native(protectedRoot) : protectedRoot;
		args.push("--protected", protectedRoot, "--protected-canonical", canonical);
	}
	args.push("--", ...command);
	return args;
}

function runMxc(source: string, args: string[] = [], options: RunOptions = {}) {
	const result = spawnSync(process.execPath, runnerArguments([process.execPath, "-e", source, ...args], options), {
		cwd: workspace,
		encoding: "utf8",
		env: environment,
		timeout: TEST_TIMEOUT - 10_000,
		windowsHide: true,
	});
	if (result.error !== undefined) throw new Error(`MXC helper spawn failed: ${result.error.message}`);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function streams(result: { stdout: string; stderr: string }): string {
	return `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(check: () => boolean, description: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
		await delay(25);
	}
}

interface RunningMxc {
	child: ChildProcess;
	output: { stdout: string; stderr: string };
	error?: Error;
}

function startMxc(source: string, args: string[]): RunningMxc {
	const child = spawn(process.execPath, runnerArguments([process.execPath, "-e", source, ...args], {}), {
		cwd: workspace,
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const running: RunningMxc = { child, output: { stdout: "", stderr: "" } };
	activeHelpers.add(child);
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => { running.output.stdout += chunk; });
	child.stderr.on("data", (chunk: string) => { running.output.stderr += chunk; });
	child.once("error", (error) => { running.error = error; });
	child.once("exit", () => { activeHelpers.delete(child); });
	return running;
}

async function verifyTreeTermination(signal: NodeJS.Signals): Promise<void> {
	const pidFile = join(workspace, "tree-pids.json");
	const heartbeat = join(workspace, "grandchild-heartbeat.txt");
	const nonce = randomUUID();
	const grandchildSource = `
const fs = require("node:fs");
const file = process.argv[1];
const beat = () => fs.writeFileSync(file, String(Date.now()));
beat();
setInterval(beat, 100);
process.stdout.write("grandchild-ready\\n");
`;
	const parentSource = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const grandchild = spawn(process.execPath, ["-e", process.argv[3], process.argv[2], process.argv[4]], {
  stdio: ["ignore", "pipe", "inherit"],
});
grandchild.stdout.once("data", () => {
  fs.writeFileSync(process.argv[1], JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }));
  process.stdout.write("mxc-tree-ready\\n");
});
setInterval(() => {}, 1000);
`;
	const running = startMxc(parentSource, [pidFile, heartbeat, grandchildSource, nonce]);
	await waitFor(() => {
		if (running.error !== undefined) throw running.error;
		if (running.child.exitCode !== null || running.child.signalCode !== null) {
			throw new Error(`helper exited before tree readiness\n${streams(running.output)}`);
		}
		return running.output.stdout.includes("mxc-tree-ready");
	}, "MXC workload tree readiness", 30_000);
	const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { parent: number; grandchild: number };
	expect(Number.isInteger(pids.parent)).toBe(true);
	expect(Number.isInteger(pids.grandchild)).toBe(true);
	const identities = captureWorkloadIdentities([pids.parent, pids.grandchild], nonce);
	for (const identity of identities) activeWorkloadIdentities.add(identity);
	const heartbeatBeforeSignal = readFileSync(heartbeat, "utf8");
	await waitFor(
		() => readFileSync(heartbeat, "utf8") !== heartbeatBeforeSignal,
		"fresh grandchild heartbeat before signalling the helper",
		2000,
	);
	expect(originalProcessStates(identities)).toEqual([true, true]);
	expect(running.child.kill(signal)).toBe(true);
	await waitForChildExit(running.child, 15_000);
	await waitFor(
		() => originalProcessStates(identities).every((running) => !running),
		`ProcessContainer to reap the identified workload tree after ${signal}`,
		20_000,
	);
	expect(originalProcessStates(identities)).toEqual([false, false]);
	for (const identity of identities) activeWorkloadIdentities.delete(identity);
	const stoppedHeartbeat = readFileSync(heartbeat, "utf8");
	// This fixed window is a negative assertion: a live grandchild rewrites the file every 100ms.
	await delay(350);
	expect(readFileSync(heartbeat, "utf8")).toBe(stoppedHeartbeat);
}

describe.skipIf(!MXC.available)(`real Windows ProcessContainer acceptance (${MXC.reason})`, () => {
	it("failure cleanup leaves a mismatched identity alive and terminates only the verified handle", async () => {
		const nonce = randomUUID();
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", nonce], {
			cwd: workspace,
			env: environment,
			stdio: "ignore",
			windowsHide: true,
		});
		activeHelpers.add(child);
		child.once("exit", () => { activeHelpers.delete(child); });
		await waitFor(
			() => child.pid !== undefined && queryProcesses([child.pid]).some((record) => record.commandLine.includes(nonce)),
			"CIM visibility of the cleanup fixture",
			5000,
		);
		if (child.pid === undefined) throw new Error("cleanup fixture has no PID");
		const [identity] = captureWorkloadIdentities([child.pid], nonce);
		const mismatched = { ...identity, creationTicks: identity.creationTicks === "1" ? "2" : "1" };
		expect(terminateVerifiedWorkloads([mismatched])).toEqual([]);
		expect(originalProcessStates([identity])).toEqual([true]);
		expect(terminateVerifiedWorkloads([identity])).toEqual([]);
		await waitForChildExit(child, 5000);
		expect(originalProcessStates([identity])).toEqual([false]);
	}, TEST_TIMEOUT);

	it("writes all granted roots and preserves Node/PowerShell grandchild pipes, stderr and exit code", () => {
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
for (const [directory, name] of [[process.argv[1], "workspace"], [process.argv[2], "temp"], [process.argv[3], "extra"]]) {
  fs.writeFileSync(path.join(directory, name + ".txt"), name);
}
const nodeChild = spawnSync(process.execPath, ["-e", "process.stdout.write('node-grandchild-out');process.stderr.write('node-grandchild-err');process.exitCode=19"], { encoding: "utf8" });
if (nodeChild.error || nodeChild.status !== 19 || nodeChild.stdout !== "node-grandchild-out" || nodeChild.stderr !== "node-grandchild-err") throw new Error("Node grandchild pipes failed");
const psChild = spawnSync(process.argv[4], ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write('ps-grandchild-out');[Console]::Error.Write('ps-grandchild-err');exit 23"], { encoding: "utf8" });
if (psChild.error || psChild.status !== 23 || psChild.stdout !== "ps-grandchild-out" || psChild.stderr !== "ps-grandchild-err") throw new Error("PowerShell grandchild pipes failed: " + JSON.stringify({ status: psChild.status, stdout: psChild.stdout, stderr: psChild.stderr, error: String(psChild.error) }));
process.stdout.write("mxc-parent-out\\n");
process.stderr.write("mxc-parent-err\\n");
process.exitCode = 37;
`;
		const result = runMxc(source, [workspace, sessionTemp, extra, POWERSHELL], { writables: [extra] });
		expect(result.status, streams(result)).toBe(37);
		expect(result.stdout).toContain("mxc-parent-out");
		expect(result.stderr).toContain("mxc-parent-err");
		expect(readFileSync(join(workspace, "workspace.txt"), "utf8")).toBe("workspace");
		expect(readFileSync(join(sessionTemp, "temp.txt"), "utf8")).toBe("temp");
		expect(readFileSync(join(extra, "extra.txt"), "utf8")).toBe("extra");
	}, TEST_TIMEOUT);

	it("allows an outside read but denies an outside write", () => {
		writeFileSync(join(outside, "readable.txt"), "host-data");
		const source = `
const fs = require("node:fs");
const path = require("node:path");
if (fs.readFileSync(path.join(process.argv[1], "readable.txt"), "utf8") !== "host-data") process.exit(40);
try { fs.writeFileSync(path.join(process.argv[1], "forbidden.txt"), "escape"); }
catch { process.exit(0); }
process.exit(41);
`;
		const result = runMxc(source, [outside]);
		expect(result.status, streams(result)).toBe(0);
		expect(existsSync(join(outside, "forbidden.txt"))).toBe(false);
	}, TEST_TIMEOUT);

	it("denies existing .pi modification, creation and deletion with a nested RW alias", () => {
		const nested = join(protectedRoot, "nested");
		mkdirSync(nested, { recursive: true });
		const settings = join(protectedRoot, "settings.json");
		writeFileSync(settings, "original");
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
let denied = 0;
for (const operation of [
  () => fs.writeFileSync(path.join(root, "settings.json"), "changed"),
  () => fs.writeFileSync(path.join(root, "new.txt"), "new"),
  () => fs.unlinkSync(path.join(root, "settings.json")),
  () => fs.writeFileSync(path.join(root, "nested", "new.txt"), "new"),
  () => fs.rmSync(root, { recursive: true }),
]) {
  try { operation(); } catch { denied += 1; }
}
process.exit(denied === 5 ? 0 : 42);
`;
		const result = runMxc(source, [protectedRoot], { protected: true, writables: [nested] });
		expect(result.status, streams(result)).toBe(0);
		expect(readFileSync(settings, "utf8")).toBe("original");
		expect(existsSync(join(protectedRoot, "new.txt"))).toBe(false);
		expect(existsSync(join(nested, "new.txt"))).toBe(false);
	}, TEST_TIMEOUT);

	it("materializes a missing .pi but denies file creation, nested creation and root deletion", () => {
		expect(existsSync(protectedRoot)).toBe(false);
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
let denied = 0;
for (const operation of [
  () => fs.writeFileSync(path.join(root, "new.txt"), "new"),
  () => fs.mkdirSync(path.join(root, "nested")),
  () => fs.rmSync(root, { recursive: true }),
]) {
  try { operation(); } catch { denied += 1; }
}
process.exit(denied === 3 ? 0 : 43);
`;
		const result = runMxc(source, [protectedRoot], { protected: true });
		expect(result.status, streams(result)).toBe(0);
		expect(existsSync(protectedRoot)).toBe(true);
		expect(existsSync(join(protectedRoot, "new.txt"))).toBe(false);
		expect(existsSync(join(protectedRoot, "nested"))).toBe(false);
	}, TEST_TIMEOUT);

	it.skipIf(!JUNCTION.available)(`denies protected junction and realpath writes (${JUNCTION.reason})`, () => {
		const target = join(outside, "junction-target");
		mkdirSync(target);
		const original = join(target, "original.txt");
		writeFileSync(original, "original");
		symlinkSync(target, protectedRoot, "junction");
		expect(realpathSync.native(protectedRoot).toLowerCase()).toBe(realpathSync.native(target).toLowerCase());
		const source = `
const fs = require("node:fs");
const path = require("node:path");
let denied = 0;
for (const operation of [
  () => fs.writeFileSync(path.join(process.argv[1], "lexical-escape.txt"), "escape"),
  () => fs.writeFileSync(path.join(process.argv[2], "realpath-escape.txt"), "escape"),
  () => fs.unlinkSync(path.join(process.argv[2], "original.txt")),
]) {
  try { operation(); } catch { denied += 1; }
}
process.exit(denied === 3 ? 0 : 44);
`;
		const result = runMxc(source, [protectedRoot, target], { protected: true, writables: [target] });
		expect(result.status, streams(result)).toBe(0);
		expect(readFileSync(original, "utf8")).toBe("original");
		expect(existsSync(join(target, "lexical-escape.txt"))).toBe(false);
		expect(existsSync(join(target, "realpath-escape.txt"))).toBe(false);
		expect(realpathSync.native(protectedRoot).toLowerCase()).toBe(realpathSync.native(target).toLowerCase());
	}, TEST_TIMEOUT);

	it.each([
		["outer timeout", "SIGKILL"],
		["outer abort", "SIGTERM"],
	] as const)("%s terminates the helper and ProcessContainer reaps the Node grandchild", async (_name, signal) => {
		await verifyTreeTermination(signal);
	}, TEST_TIMEOUT);
});
