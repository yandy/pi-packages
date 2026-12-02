import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import {
	buildWindowsCommandLine,
	processGroupAlive,
	quoteWindowsShellArg,
	reapTree,
	runTracked,
	TrackedProcessError,
	writeTrackedStdin,
} from "../../scripts/lib/process-tree.mjs";

/** 临时目录，测试结束后删除。 */
const tempRoots: string[] = [];

/** 本次测试派生过的后代 pid，兜底强杀，避免失败路径把 `sleep` 留在 CI 里。 */
const spawnedPids: number[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-process-tree-"));
	tempRoots.push(dir);
	return dir;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 等条件成立（10ms 轮询，默认 2s 封顶）。 */
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) return false;
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
	}
	return true;
}

/** 直接子进程退出后，后代 pid 才写得进文件。 */
function readPidFile(path: string): number {
	const text = readFileSync(path, "utf8").trim();
	return Number(text);
}

afterEach(() => {
	for (const pid of spawnedPids.splice(0)) {
		if (!isAlive(pid)) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// 已经退出。
		}
	}
	for (const dir of tempRoots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 进程组断言只在 POSIX 运行；Windows 用下面的真实 Node 后代断言 taskkill /T 的树回收。
const posixIt = process.platform === "win32" ? it.skip : it;
const windowsIt = process.platform === "win32" ? it : it.skip;

describe("Windows shell argument quoting", () => {
	it.each([
		{ name: "empty argument", argument: "", expected: '""' },
		{ name: "plain argument", argument: "plain", expected: '"plain"' },
		{
			name: "spaces",
			argument: "C:\\Users\\John Doe\\Temp",
			expected: '"C:\\Users\\John Doe\\Temp"',
		},
		{ name: "internal quotes", argument: 'say "hello"', expected: '"say ""hello"""' },
		{
			name: "backslashes before an internal quote",
			argument: String.raw`a\"b`,
			expected: String.raw`"a\\""b"`,
		},
		{ name: "trailing backslash", argument: "C:\\Temp\\", expected: '"C:\\Temp\\\\"' },
		{ name: "cmd metacharacters", argument: "a & b ^ c | d", expected: '"a & b ^ c | d"' },
	])("quotes $name", ({ argument, expected }) => {
		expect(quoteWindowsShellArg(argument)).toBe(expected);
	});

	it("quotes the command and every argument in one command line", () => {
		expect(buildWindowsCommandLine("C:\\Program Files\\nodejs\\node.exe", ["-e", "process.exit(3)"])).toBe(
			'"C:\\Program Files\\nodejs\\node.exe" "-e" "process.exit(3)"',
		);
	});
});

describe("runTracked", () => {
	it("collects stdout and the exit status of a finished command", async () => {
		// 用 node 自身起进程，Windows 上也能跑（没有 `sh`）。
		const result = await runTracked(
			process.execPath,
			["-e", "process.stdout.write('hello'); process.exit(3)"],
			{ timeoutMs: 10_000 },
		);

		expect(result.status).toBe(3);
		expect(result.stdout.trim()).toBe("hello");
	});

	it("routes an early-exit stdin EPIPE to the RPC failure path", async () => {
		const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
		const stdin = new Writable({
			write(_chunk, _encoding, callback) {
				// 确定性模拟 RPC 目标在请求写入前退出，不依赖真实进程的调度时序。
				callback(epipe);
			},
		});

		const reported = new Promise<Error>((resolveReported) => {
			writeTrackedStdin({ stdin }, "request\n", resolveReported);
		});

		await expect(reported).resolves.toBe(epipe);
	});

	posixIt("reaps the whole process group before reporting a timeout", async () => {
		const pidFile = join(tempDir(), "grandchild.pid");
		// 子树：sh（组长）派生 sleep 后代并留下两个 pid（后代、自己），然后一直等到被强杀。
		const script = 'sleep 300 & echo $! > "$0"; echo $$ >> "$0"; wait';

		const failure = await runTracked("sh", ["-c", script, pidFile], { timeoutMs: 300 }).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(TrackedProcessError);
		expect((failure as TrackedProcessError).timedOut).toBe(true);
		expect((failure as Error).message).toContain("强杀进程树");

		const [grandchildPid, groupPid] = readFileSync(pidFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => Number(line.trim()));
		spawnedPids.push(grandchildPid, groupPid);
		expect(grandchildPid).toBeGreaterThan(0);

		// 关键断言：抛错前后代**已经**退出且进程组已消失（含被回收的僵尸），
		// 调用方立刻删临时目录是安全的。
		expect(processGroupAlive(groupPid)).toBe(false);
		expect(isAlive(grandchildPid)).toBe(false);
	});

	posixIt("waits for group members that outlive the direct child", async () => {
		const pidFile = join(tempDir(), "orphan.pid");
		// 直接子进程立刻退出，把 sleep 后代留在组里：只等 `exit` 事件会误以为已经清理干净。
		const child = spawn("sh", ["-c", `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; exit 0`], {
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		await new Promise((resolveExit) => child.once("exit", resolveExit));
		expect(await waitFor(() => (readFileSize(pidFile) > 0))).toBe(true);

		const orphanPid = readPidFile(pidFile);
		spawnedPids.push(orphanPid);
		expect(isAlive(orphanPid)).toBe(true);

		const reaped = await reapTree(child, { exitGraceMs: 100, killGraceMs: 10_000 });

		expect(reaped).toBe(true);
		// 组已消失：既没有 sleep 后代，也没有未回收的僵尸（僵尸同样占着 pgid）。
		expect(processGroupAlive(child.pid as number)).toBe(false);
		expect(isAlive(orphanPid)).toBe(false);
	});

	windowsIt("reaps a Node descendant before reporting a timeout on Windows", async () => {
		const pidFile = join(tempDir(), "descendant.pid");
		// 直接子进程和后代都是 Node；后代不脱离任务树，并由父进程在超时前写下 pid。
		const script = `
			const { spawn } = require("node:child_process");
			const { writeFileSync } = require("node:fs");
			const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			writeFileSync(process.argv[1], String(descendant.pid));
			setInterval(() => {}, 1000);
		`;
		const outcome = runTracked(process.execPath, ["-e", script, pidFile], {
			shell: false,
			timeoutMs: 5_000,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);

		const wrotePid = await waitFor(() => readFileSize(pidFile) > 0, 4_000);
		const failure = await outcome;
		expect(failure).toBeInstanceOf(TrackedProcessError);
		expect((failure as TrackedProcessError).timedOut).toBe(true);
		expect(wrotePid).toBe(true);

		const descendantPid = readPidFile(pidFile);
		spawnedPids.push(descendantPid);
		expect(descendantPid).toBeGreaterThan(0);
		// taskkill /T /F 返回且直接子进程退出后，后代也必须已经退出。
		expect(isAlive(descendantPid)).toBe(false);
	}, 30_000);
});

/** 文件存在且非空时返回字节数，否则 0。 */
function readFileSize(path: string): number {
	try {
		return readFileSync(path, "utf8").length;
	} catch {
		return 0;
	}
}
