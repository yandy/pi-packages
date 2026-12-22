import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectTcp, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MXC_PROBE_ENTRY, MXC_RUNNER_ENTRY } from "../fixtures/mxc-entry";
import {
	createPosixTreeFixture,
	findPosixTreeIdentities,
	originalPosixProcessStates,
	type PosixProcessIdentity,
	terminateVerifiedPosixProcesses,
} from "../fixtures/posix-process-tree";

const TEST_TIMEOUT = 90_000;

interface Capability {
	available: boolean;
	reason: string;
}

function isolatedEnvironment(root: string, sessionTemp: string): Record<string, string> {
	const agentDir = join(sessionTemp, "agent");
	mkdirSync(agentDir, { recursive: true });
	return {
		HOME: sessionTemp,
		LANG: "C.UTF-8",
		PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
		PI_CODING_AGENT_DIR: agentDir,
		SANDBOX_MXC_E2E: "1",
		TEMP: sessionTemp,
		TMP: sessionTemp,
		TMPDIR: sessionTemp,
	};
}

function probeBubblewrap(): Capability {
	const root = mkdtempSync(join(tmpdir(), "sandbox-mxc-bwrap-capability-"));
	try {
		const result = spawnSync(process.execPath, [MXC_PROBE_ENTRY, "--backend", "bubblewrap"], {
			cwd: root,
			encoding: "utf8",
			env: isolatedEnvironment(root, root),
			timeout: 20_000,
		});
		if (result.error !== undefined) return { available: false, reason: `host probe failed: ${result.error.message}` };
		if (result.status !== 0) return { available: false, reason: `host probe exited ${String(result.status)}` };
		let report: Record<string, unknown>;
		try {
			report = JSON.parse(result.stdout) as Record<string, unknown>;
		} catch {
			return { available: false, reason: "host probe returned malformed JSON" };
		}
		const available = report.available === true
			&& report.backend === "bubblewrap"
			&& report.platformSupported === true
			&& report.backendAvailable === true
			&& report.network === true;
		return {
			available,
			reason: available
				? "Bubblewrap backend and egress proxy enforcement confirmed"
				: `required Bubblewrap filesystem/network capabilities unavailable (${result.stdout.trim()})`,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const BUBBLEWRAP = probeBubblewrap();
if (!BUBBLEWRAP.available) console.warn(`SKIP real Bubblewrap acceptance: ${BUBBLEWRAP.reason}`);

let root = "";
let workspace = "";
let sessionTemp = "";
let extra = "";
let outside = "";
let protectedRoot = "";
let environment: Record<string, string> = {};
const runningHelpers = new Set<RunningMxc>();
const activeWorkloadIdentities = new Set<PosixProcessIdentity>();
const hostServers = new Set<Server>();
const hostSockets = new Set<Socket>();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sandbox-mxc-bwrap-e2e-"));
	workspace = join(root, "workspace");
	sessionTemp = join(root, "session-temp");
	extra = join(root, "extra");
	outside = join(root, "outside");
	protectedRoot = join(workspace, ".pi");
	for (const directory of [workspace, sessionTemp, extra, outside]) mkdirSync(directory, { recursive: true });
	environment = isolatedEnvironment(root, sessionTemp);
});

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(check: () => boolean, description: string, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
		await delay(25);
	}
}

async function waitForChildExit(child: ChildProcess, timeoutMs = 15_000): Promise<void> {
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

async function stopHelper(running: RunningMxc): Promise<void> {
	if (running.groupStopped) return;
	const { child, pgid } = running;
	if (pgid === undefined && running.error !== undefined) {
		running.groupStopped = true;
		return;
	}
	if (pgid !== undefined) {
		try {
			// Kill the detached group even when its leader already exited and left a workload behind.
			process.kill(-pgid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	} else if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL");
	}
	await new Promise<void>((resolve, reject) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			child.off("exit", done);
			reject(new Error(`detached helper pid ${String(child.pid)} did not exit after group cleanup`));
		}, 5000);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		child.once("exit", done);
	});
	running.groupStopped = true;
}

async function closeHostServer(server: Server): Promise<void> {
	if (!server.listening) return;
	for (const socket of hostSockets) socket.destroy();
	hostSockets.clear();
	await new Promise<void>((resolve) => { server.close(() => resolve()); });
}

afterEach(async () => {
	for (const running of runningHelpers) await stopHelper(running);
	runningHelpers.clear();
	for (const server of hostServers) await closeHostServer(server);
	hostServers.clear();
	const identities = [...activeWorkloadIdentities];
	const cleanupFailures = terminateVerifiedPosixProcesses(identities);
	if (identities.length > 0) {
		try {
			await waitFor(
				() => originalPosixProcessStates(identities).every((active) => !active),
				"verified Bubblewrap workload cleanup",
				5000,
			);
		} catch (error) {
			cleanupFailures.push(String(error));
		}
	}
	activeWorkloadIdentities.clear();
	if (root.length > 0) rmSync(root, { recursive: true, force: true });
	expect(cleanupFailures, "PID-reuse-safe workload cleanup").toEqual([]);
});

interface RunOptions {
	writables?: string[];
	protected?: boolean;
	mode?: "workspace-write" | "read-only";
}

function runnerArguments(command: string[], options: RunOptions): string[] {
	const args = [
		MXC_RUNNER_ENTRY,
		"--backend", "bubblewrap",
		"--workspace", workspace,
		"--temp", sessionTemp,
		"--mode", options.mode ?? "workspace-write",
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
	});
	if (result.error !== undefined) throw new Error(`MXC helper spawn failed: ${result.error.message}`);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function streams(result: { stdout: string; stderr: string }): string {
	return `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

interface RunningMxc {
	child: ChildProcess;
	pgid: number | undefined;
	groupStopped: boolean;
	output: { stdout: string; stderr: string };
	error?: Error;
}

function startMxc(source: string, args: string[] = []): RunningMxc {
	const child = spawn(process.execPath, runnerArguments([process.execPath, "-e", source, ...args], {}), {
		cwd: workspace,
		detached: true,
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const running: RunningMxc = { child, pgid: child.pid, groupStopped: false, output: { stdout: "", stderr: "" } };
	runningHelpers.add(running);
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => { running.output.stdout += chunk; });
	child.stderr.on("data", (chunk: string) => { running.output.stderr += chunk; });
	child.once("error", (error) => { running.error = error; });
	// Keep the independent PGID until afterEach even if the leader exits before its workload.
	return running;
}

async function listenOnHost(): Promise<{ server: Server; port: number; connections: string[] }> {
	const connections: string[] = [];
	const server = createServer((socket) => {
		hostSockets.add(socket);
		socket.once("close", () => { hostSockets.delete(socket); });
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => { data += chunk; });
		socket.once("end", () => { socket.end(`mxc-host-ack:${data}`); });
		socket.on("close", () => { if (data.length > 0) connections.push(data); });
	});
	hostServers.add(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("host server has no TCP port");
	return { server, port: address.port, connections };
}

async function requestHostListener(port: number, token: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connectTcp({ host: "127.0.0.1", port });
		let data = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("known host listener did not answer"));
		}, 3000);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => { data += chunk; });
		socket.once("connect", () => { socket.end(token); });
		socket.once("end", () => {
			clearTimeout(timer);
			resolve(data);
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

async function reserveHostPort(): Promise<number> {
	const server = createServer();
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("no ephemeral host port");
		return address.port;
	} finally {
		if (server.listening) await new Promise<void>((resolve) => { server.close(() => resolve()); });
	}
}

type IngressProbe =
	| { status: "denied"; code: string }
	| { status: "workload-connected" }
	| { status: "inconclusive"; detail: string };

const EXPECTED_NETWORK_DENIALS = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);

/** Only expected policy errors/timeouts are denial; an unrelated listener is never a policy verdict. */
async function probeHostConnection(port: number, token: string): Promise<IngressProbe> {
	return new Promise((resolve) => {
		const socket = connectTcp({ host: "127.0.0.1", port });
		let settled = false;
		let connected = false;
		let data = "";
		const done = (verdict: IngressProbe) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(verdict);
		};
		const timer = setTimeout(() => {
			done(connected
				? { status: "inconclusive", detail: "connected peer did not return the workload token" }
				: { status: "denied", code: "ETIMEDOUT" });
		}, 1500);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => { data += chunk; });
		socket.once("connect", () => {
			connected = true;
			socket.end(token);
		});
		socket.once("end", () => {
			done(data === `mxc-ingress-ok:${token}`
				? { status: "workload-connected" }
				: { status: "inconclusive", detail: "connected peer returned a different token" });
		});
		socket.once("error", (error: NodeJS.ErrnoException) => {
			const code = error.code ?? "UNKNOWN";
			done(!connected && EXPECTED_NETWORK_DENIALS.has(code)
				? { status: "denied", code }
				: { status: "inconclusive", detail: `unexpected socket error ${code}` });
		});
	});
}

function latestIngressHeartbeat(output: string): { sequence: number; listening: boolean } {
	const matches = [...output.matchAll(/mxc-ingress-alive:(\d+):(true|false)/gu)];
	const latest = matches.at(-1);
	if (latest === undefined) return { sequence: 0, listening: false };
	return { sequence: Number(latest[1]), listening: latest[2] === "true" };
}

function assertHelperActive(running: RunningMxc): void {
	if (running.error !== undefined) throw running.error;
	if (running.child.exitCode !== null || running.child.signalCode !== null) {
		throw new Error(`Bubblewrap network workload exited early\n${streams(running.output)}`);
	}
}

/** Signal only the helper: a host process-group kill would hide whether Bubblewrap reaped the tree. */
async function verifyTreeTermination(signal: NodeJS.Signals): Promise<void> {
	const fixture = createPosixTreeFixture(workspace);
	const running = startMxc(fixture.source, fixture.args);
	await waitFor(() => {
		assertHelperActive(running);
		return running.output.stdout.includes("mxc-tree-ready");
	}, "Bubblewrap workload tree readiness", 30_000);
	let identities: PosixProcessIdentity[] = [];
	await waitFor(() => {
		identities = findPosixTreeIdentities(fixture.nonce);
		return (
			identities.filter((identity) => identity.role === "parent").length >= 2 &&
			identities.filter((identity) => identity.role === "grandchild").length === 1
		);
	}, "host-visible helper/workload parent and nonce-identified grandchild", 5000);
	expect(identities.filter((identity) => identity.role === "parent").length).toBeGreaterThanOrEqual(2);
	expect(identities.filter((identity) => identity.role === "grandchild")).toHaveLength(1);
	for (const identity of identities) activeWorkloadIdentities.add(identity);
	expect(originalPosixProcessStates(identities)).toEqual(identities.map(() => true));
	const heartbeatBeforeSignal = readFileSync(fixture.heartbeat, "utf8");
	await waitFor(
		() => readFileSync(fixture.heartbeat, "utf8") !== heartbeatBeforeSignal,
		"fresh Bubblewrap grandchild heartbeat before helper termination",
		2000,
	);

	expect(running.child.kill(signal)).toBe(true);
	await waitForChildExit(running.child);
	expect(running.child.signalCode).toBe(signal);
	await waitFor(
		() => originalPosixProcessStates(identities).every((active) => !active),
		`Bubblewrap to reap every identified workload process after ${signal}`,
		20_000,
	);
	expect(originalPosixProcessStates(identities)).toEqual(identities.map(() => false));
	const stoppedHeartbeat = readFileSync(fixture.heartbeat, "utf8");
	// The live grandchild rewrites every 100ms; this fixed window proves that updates stopped.
	await delay(350);
	expect(readFileSync(fixture.heartbeat, "utf8")).toBe(stoppedHeartbeat);
	for (const identity of identities) activeWorkloadIdentities.delete(identity);
	running.groupStopped = true;
}

describe.skipIf(!BUBBLEWRAP.available)(`real Bubblewrap acceptance (${BUBBLEWRAP.reason})`, () => {
	it("writes granted roots and preserves stdout/stderr, exit code and a piped Node grandchild", () => {
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const nullFd = fs.openSync("/dev/null", "r+");
fs.closeSync(nullFd);
const ignored = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
if (ignored.error || ignored.status !== 0) throw new Error("ignored-stdio spawn failed");
const procSelfPid = fs.readlinkSync("/proc/self").split("/").pop();
if (procSelfPid !== String(process.pid)) throw new Error("private /proc PID namespace missing");
for (const [directory, name] of [[process.argv[1], "workspace"], [process.argv[2], "temp"], [process.argv[3], "extra"]]) {
  fs.writeFileSync(path.join(directory, name + ".txt"), name);
}
const child = spawnSync(process.execPath, ["-e", "process.stdout.write('grandchild-out');process.stderr.write('grandchild-err');process.exitCode=19"], { encoding: "utf8" });
if (child.error || child.status !== 19 || child.stdout !== "grandchild-out" || child.stderr !== "grandchild-err") throw new Error("grandchild pipes failed");
process.stdout.write("mxc-parent-out\\n");
process.stderr.write("mxc-parent-err\\n");
process.exitCode = 37;
`;
		const result = runMxc(source, [workspace, sessionTemp, extra], { writables: [extra] });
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

	it("keeps workspace, session temp and outside read-only in read-only mode", () => {
		writeFileSync(join(workspace, "readable.txt"), "workspace-data");
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const [workspaceRoot, tempRoot, outsideRoot] = process.argv.slice(1);
if (fs.readFileSync(path.join(workspaceRoot, "readable.txt"), "utf8") !== "workspace-data") process.exit(60);
const nullFd = fs.openSync("/dev/null", "r+");
fs.closeSync(nullFd);
let denied = 0;
for (const target of [path.join(workspaceRoot, "new.txt"), path.join(tempRoot, "new.txt"), path.join(outsideRoot, "new.txt")]) {
  try { fs.writeFileSync(target, "new"); } catch { denied += 1; }
}
process.exit(denied === 3 ? 0 : 61);
`;
		const result = runMxc(source, [workspace, sessionTemp, outside], { mode: "read-only" });
		expect(result.status, streams(result)).toBe(0);
		for (const directory of [workspace, sessionTemp, outside]) {
			expect(existsSync(join(directory, "new.txt"))).toBe(false);
		}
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
		expect(existsSync(protectedRoot)).toBe(true);
		expect(readFileSync(settings, "utf8")).toBe("original");
		expect(existsSync(join(protectedRoot, "new.txt"))).toBe(false);
		expect(existsSync(join(nested, "new.txt"))).toBe(false);
	}, TEST_TIMEOUT);

	it("materializes a missing .pi but denies file/nested creation and root deletion", () => {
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

	it("allows egress but denies host loopback while the known host listener stays reachable", async () => {
		const host = await listenOnHost();
		const beforeToken = `before-${randomUUID()}`;
		const afterToken = `after-${randomUUID()}`;
		const sandboxToken = `sandbox-${randomUUID()}`;
		expect(await requestHostListener(host.port, beforeToken)).toBe(`mxc-host-ack:${beforeToken}`);
		const source = `
const net = require("node:net");
(async () => {
  const response = await fetch("https://example.com/", { signal: AbortSignal.timeout(20000) });
  if (response.status < 200 || response.status >= 400) throw new Error("egress status " + response.status);
  await response.arrayBuffer();
  const code = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(process.argv[1]) });
    let settled = false;
    const done = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => done("ETIMEDOUT"), 1500);
    socket.once("connect", () => {
      socket.write(process.argv[2]);
      done(undefined, new Error("host loopback connection was allowed"));
    });
    socket.once("error", (error) => {
      const allowed = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);
      if (allowed.has(error.code)) done(error.code);
      else done(undefined, error);
    });
  });
  process.stdout.write("mxc-host-loopback-denied:" + code + "\\n");
  setInterval(() => {}, 1000);
})().catch((error) => { console.error(error); process.exit(51); });
`;
		const running = startMxc(source, [String(host.port), sandboxToken]);
		try {
			await waitFor(() => {
				assertHelperActive(running);
				return /mxc-host-loopback-denied:(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)/u.test(running.output.stdout);
			}, "Bubblewrap egress and classified host-loopback denial", 40_000);
			expect(await requestHostListener(host.port, afterToken)).toBe(`mxc-host-ack:${afterToken}`);
			await waitFor(() => host.connections.includes(afterToken), "host listener close accounting");
			expect(host.connections).toContain(beforeToken);
			expect(host.connections).not.toContain(sandboxToken);
		} finally {
			await stopHelper(running);
		}
	}, TEST_TIMEOUT);

	it("denies inbound ingress only while the identified workload listener is alive", async () => {
		let lastInconclusive = "";
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			const port = await reserveHostPort();
			const token = randomUUID();
			const source = `
const net = require("node:net");
(async () => {
  const token = process.argv[2];
  const ingress = net.createServer((socket) => {
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.once("end", () => socket.end(data === token ? "mxc-ingress-ok:" + token : "wrong-token"));
  });
  await new Promise((resolve, reject) => {
    ingress.once("error", reject);
    ingress.listen(Number(process.argv[1]), "0.0.0.0", resolve);
  });
  let sequence = 0;
  const beat = () => {
    sequence += 1;
    process.stdout.write("mxc-ingress-alive:" + sequence + ":" + ingress.listening + "\\n");
  };
  beat();
  setInterval(beat, 100);
  process.stdout.write("mxc-ingress-port:" + ingress.address().port + "\\n");
})().catch((error) => { console.error(error); process.exit(52); });
`;
			const running = startMxc(source, [String(port), token]);
			try {
				await waitFor(() => {
					assertHelperActive(running);
					return running.output.stdout.includes(`mxc-ingress-port:${port}`)
						&& latestIngressHeartbeat(running.output.stdout).sequence >= 2;
				}, "live Bubblewrap workload listener", 20_000);
				const before = latestIngressHeartbeat(running.output.stdout);
				expect(before.listening).toBe(true);
				const probe = await probeHostConnection(port, token);
				await waitFor(() => {
					assertHelperActive(running);
					const after = latestIngressHeartbeat(running.output.stdout);
					return after.sequence > before.sequence && after.listening;
				}, "fresh ingress.listening heartbeat after host probe", 3000);
				if (probe.status === "inconclusive") {
					lastInconclusive = probe.detail;
					continue;
				}
				expect(probe.status).toBe("denied");
				if (probe.status === "denied") expect(EXPECTED_NETWORK_DENIALS.has(probe.code)).toBe(true);
				return;
			} finally {
				await stopHelper(running);
			}
		}
		throw new Error(`inbound probe stayed inconclusive after port retries: ${lastInconclusive}`);
	}, TEST_TIMEOUT);

	it.each([
		["outer timeout", "SIGKILL"],
		["outer abort", "SIGTERM"],
	] as const)("%s terminates the helper and Bubblewrap reaps the identified workload tree", async (_name, signal) => {
		await verifyTreeTermination(signal);
	}, TEST_TIMEOUT);
});
