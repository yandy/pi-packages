/**
 * 只有 Windows 才成立的事实：`taskkill /T /F` 同步终止整棵进程树。这条断言依赖真实的 Windows
 * 任务树，所以放在 `tests/win32/`；其它平台由 `vitest.config.ts` 按目录排除。
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hostFor, terminateTree } from "../../src/host.js";

/** 临时目录，测试结束后删除。 */
const tempRoots: string[] = [];

/** 本次测试派生过的后代 pid，兜底强杀，避免失败路径把常驻进程留在 CI 里。 */
const spawnedPids: number[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-shared-host-tree-"));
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
