import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectTcp, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MXC_PROBE_ENTRY, MXC_RUNNER_ENTRY } from "../fixtures/mxc-entry";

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

function probeSeatbelt(): Capability {
	const root = mkdtempSync(join(tmpdir(), "sandbox-mxc-seatbelt-capability-"));
	try {
		const result = spawnSync(process.execPath, [MXC_PROBE_ENTRY, "--backend", "seatbelt"], {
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
			&& report.backend === "seatbelt"
			&& report.platformSupported === true
			&& report.backendAvailable === true;
		return {
			available,
			reason: available
				? "Seatbelt backend and native assets confirmed"
				: `required Seatbelt backend/native assets unavailable (${result.stdout.trim()})`,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const SEATBELT = probeSeatbelt();
if (!SEATBELT.available) console.warn(`SKIP real Seatbelt acceptance: ${SEATBELT.reason}`);

let root = "";
let workspace = "";
let sessionTemp = "";
let extra = "";
let outside = "";
let protectedRoot = "";
let environment: Record<string, string> = {};
const runningHelpers = new Set<RunningMxc>();
const hostServers = new Set<Server>();
const hostSockets = new Set<Socket>();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sandbox-mxc-seatbelt-e2e-"));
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

async function stopHelper(running: RunningMxc): Promise<void> {
	const { child } = running;
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (child.pid !== undefined) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
		}
	} else {
		child.kill("SIGKILL");
	}
	await new Promise<void>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once("exit", () => resolve());
	});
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
	if (root.length > 0) rmSync(root, { recursive: true, force: true });
});

interface RunOptions {
	writables?: string[];
	protected?: boolean;
}

function runnerArguments(command: string[], options: RunOptions): string[] {
	const args = [
		MXC_RUNNER_ENTRY,
		"--backend", "seatbelt",
		"--workspace", workspace,
		"--temp", sessionTemp,
		"--mode", "workspace-write",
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
	const running: RunningMxc = { child, output: { stdout: "", stderr: "" } };
	runningHelpers.add(running);
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => { running.output.stdout += chunk; });
	child.stderr.on("data", (chunk: string) => { running.output.stderr += chunk; });
	child.once("error", (error) => { running.error = error; });
	child.once("exit", () => { runningHelpers.delete(running); });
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

async function requestHostIngress(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connectTcp({ host: "127.0.0.1", port });
		let data = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("timed out connecting to the Seatbelt workload listener"));
		}, 3000);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => { data += chunk; });
		socket.once("connect", () => { socket.write("host-probe"); });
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

describe.skipIf(!SEATBELT.available)(`real Seatbelt acceptance (${SEATBELT.reason})`, () => {
	it("writes granted roots and preserves stdout/stderr, exit code and a piped Node grandchild", () => {
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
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

	it("allows egress, host loopback and inbound ingress on a supported host", async () => {
		const host = await listenOnHost();
		const source = `
const net = require("node:net");
(async () => {
  const response = await fetch("https://example.com/", { signal: AbortSignal.timeout(20000) });
  if (response.status < 200 || response.status >= 400) throw new Error("egress status " + response.status);
  await response.arrayBuffer();
  const ingress = net.createServer((socket) => socket.end("mxc-ingress-ok"));
  await new Promise((resolve, reject) => {
    ingress.once("error", reject);
    ingress.listen(0, "127.0.0.1", resolve);
  });
  process.stdout.write("mxc-ingress-port:" + ingress.address().port + "\\n");
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(process.argv[1]) });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("host loopback timed out")); }, 3000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.end("mxc-host-loopback-ok");
      resolve();
    });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
})().catch((error) => { console.error(error); process.exit(51); });
`;
		const running = startMxc(source, [String(host.port)]);
		await waitFor(() => {
			if (running.error !== undefined) throw running.error;
			if (running.child.exitCode !== null || running.child.signalCode !== null) {
				throw new Error(`Seatbelt network workload exited early\n${streams(running.output)}`);
			}
			return /mxc-ingress-port:\d+/u.test(running.output.stdout) && host.connections.includes("mxc-host-loopback-ok");
		}, "Seatbelt egress and host-loopback checks", 40_000);
		const match = /mxc-ingress-port:(\d+)/u.exec(running.output.stdout);
		expect(match).not.toBeNull();
		expect(await requestHostIngress(Number(match?.[1]))).toBe("mxc-ingress-ok");
		expect(host.connections).toContain("mxc-host-loopback-ok");
	}, TEST_TIMEOUT);
});
