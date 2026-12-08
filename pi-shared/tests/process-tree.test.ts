import { Writable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { runTracked, writeTrackedStdin } from "../../scripts/lib/process-tree.ts";
import { cleanupTracked } from "./fixtures/process-tree.ts";

afterEach(cleanupTracked);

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
});
