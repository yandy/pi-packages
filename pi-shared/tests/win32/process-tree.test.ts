/**
 * 只在 Windows 成立的断言：`taskkill /T /F` 同步终止整棵任务树。这条用例依赖真实的 Windows
 * 任务树，所以放在 `tests/win32/`；其它平台由 `vitest.config.ts` 按目录排除。
 */
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runTracked, TrackedProcessError } from "../../../scripts/lib/process-tree.ts";
import { cleanupTracked, isAlive, readFileSize, readPidFile, tempDir, trackPid, waitFor } from "../fixtures/process-tree.ts";

afterEach(cleanupTracked);

describe("process tree on Windows", () => {
	it(
		"reaps a Node descendant before reporting a timeout on Windows",
		async () => {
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
			trackPid(descendantPid);
			expect(descendantPid).toBeGreaterThan(0);
			// taskkill /T /F 返回且直接子进程退出后，后代也必须已经退出。
			expect(isAlive(descendantPid)).toBe(false);
		},
		30_000,
	);
});
