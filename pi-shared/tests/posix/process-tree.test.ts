/**
 * 只在 POSIX 成立的断言：`detached: true` 建出的进程组必须整组消失，且僵尸也算「还在」。
 * 这些用例依赖真实的进程组语义，所以放在 `tests/posix/`；Windows 由 `vitest.config.ts` 按目录排除。
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { processGroupAlive, reapTree, runTracked, TrackedProcessError } from "../../../scripts/lib/process-tree.ts";
import {
	cleanupTracked,
	isAlive,
	readFileSize,
	readPidFile,
	tempDir,
	trackPid,
	waitFor,
} from "../fixtures/process-tree.ts";

afterEach(cleanupTracked);

describe("process tree on POSIX", () => {
	it("reaps the whole process group before reporting a timeout", async () => {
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
		trackPid(grandchildPid);
		trackPid(groupPid);
		expect(grandchildPid).toBeGreaterThan(0);

		// 关键断言：抛错前后代**已经**退出且进程组已消失（含被回收的僵尸），
		// 调用方立刻删临时目录是安全的。
		expect(processGroupAlive(groupPid)).toBe(false);
		expect(isAlive(grandchildPid)).toBe(false);
	});

	it("waits for group members that outlive the direct child", async () => {
		const pidFile = join(tempDir(), "orphan.pid");
		// 直接子进程立刻退出，把 sleep 后代留在组里：只等 `exit` 事件会误以为已经清理干净。
		const child = spawn("sh", ["-c", `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; exit 0`], {
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		await new Promise((resolveExit) => child.once("exit", resolveExit));
		expect(await waitFor(() => readFileSize(pidFile) > 0)).toBe(true);

		const orphanPid = readPidFile(pidFile);
		trackPid(orphanPid);
		expect(isAlive(orphanPid)).toBe(true);

		const reaped = await reapTree(child, { exitGraceMs: 100, killGraceMs: 10_000 });

		expect(reaped).toBe(true);
		// 组已消失：既没有 sleep 后代，也没有未回收的僵尸（僵尸同样占着 pgid）。
		expect(processGroupAlive(child.pid as number)).toBe(false);
		expect(isAlive(orphanPid)).toBe(false);
	});
});
