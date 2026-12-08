/**
 * 只有 Windows 才成立的事实：`taskkill /T /F` 同步终止整棵进程树，以及带扩展名的命令垫片
 * 在真实文件系统上先于裸名文件命中。这两类断言依赖真实的 Windows 文件系统与任务树，所以放在
 * `tests/win32/`；其它平台由 `vitest.config.ts` 按目录排除。
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hostFor, terminateTree, win32Paths } from "../../src/host.js";

/** 临时目录，测试结束后删除。 */
const tempRoots: string[] = [];

/** 本次测试派生过的后代 pid，兜底强杀，避免失败路径把常驻进程留在 CI 里。 */
const spawnedPids: number[] = [];

function tempDir(prefix = "pi-shared-host-tree-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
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

/** 等条件成立（10ms 轮询）。 */
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) return false;
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
	}
	return true;
}

/** 文件存在且非空时返回字节数，否则 0。 */
function readFileSize(path: string): number {
	try {
		return readFileSync(path, "utf8").length;
	} catch {
		return 0;
	}
}

function readPidFile(path: string): number {
	return Number(readFileSync(path, "utf8").trim());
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

describe("command resolution on a real filesystem", () => {
	it("an extensioned shim wins over the bare script next to it", () => {
		const root = tempDir("pi-shared-host-resolve-");
		const bin = join(root, "bin");
		mkdirSync(bin);
		// npm 的 bin 目录形态：裸名是给 POSIX 的 shell 脚本，Windows 真正的入口是 `.cmd` 垫片。
		writeFileSync(join(bin, "srv"), '#!/bin/sh\nexec node "$basedir/srv.js"\n');
		writeFileSync(join(bin, "srv.cmd"), '@node "%~dp0srv.js" %*\n');

		const resolved = hostFor("win32").resolveCommand("srv", { env: { PATH: bin }, cwd: root });

		expect(resolved).toBeDefined();
		// 适配器优先探测带扩展名的候选，压过同目录的裸名文件；返回的是它探测到的拼写。带扩展名的候选按 PATHEXT
		// 的顺序生成（.COM、.EXE、.BAT、.CMD），所以命中的是 `srv.CMD`，与磁盘上的 `srv.cmd` 只有大小写不同。
		// 按平台的大小写规则折叠后比较，仍然区分裸名文件与带扩展名的文件。
		expect(win32Paths.key(String(resolved))).toBe(win32Paths.key(win32.join(bin, "srv.cmd")));
	});

	it("falls back to the bare file when no extensioned spelling exists", () => {
		const root = tempDir("pi-shared-host-resolve-");
		const bin = join(root, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "srv"), '#!/bin/sh\n');

		const resolved = hostFor("win32").resolveCommand("srv", { env: { PATH: bin }, cwd: root });

		expect(resolved).toBe(join(bin, "srv"));
	});
});

describe("tree termination", () => {
	it(
		"`terminateTree` ends real descendants with taskkill /T",
		async () => {
			const pidFile = join(tempDir(), "descendant.pid");
			// 直接子进程和后代都是 Node；后代不脱离任务树，并由父进程写下它的 pid。
			const script = `
				const { spawn } = require("node:child_process");
				const { writeFileSync } = require("node:fs");
				const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
				writeFileSync(process.argv[1], String(descendant.pid));
				setInterval(() => {}, 1000);
			`;
			const child = spawn(process.execPath, ["-e", script, pidFile], { stdio: "ignore" });
			// 先登记直接子进程：后续断言失败时兜底强杀也不会把它留在 CI 里。
			if (child.pid !== undefined) spawnedPids.push(child.pid);

			expect(await waitFor(() => readFileSize(pidFile) > 0, 10_000)).toBe(true);
			const descendantPid = readPidFile(pidFile);
			spawnedPids.push(descendantPid);
			expect(descendantPid).toBeGreaterThan(0);
			expect(isAlive(descendantPid)).toBe(true);

			expect(terminateTree(child, "SIGKILL", hostFor("win32"))).toBe(true);

			expect(await waitFor(() => !isAlive(descendantPid), 10_000)).toBe(true);
		},
		30_000,
	);

	it("`terminateTree` reports false for a pid that does not exist", () => {
		// pid 0 无法被终止（taskkill 直接拒绝），也不会碰巧是别的进程。
		expect(terminateTree({ pid: 0 } as ChildProcess, "SIGKILL", hostFor("win32"))).toBe(false);
	});
});
