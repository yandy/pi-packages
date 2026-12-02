import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROBE_POLL_INTERVAL_MS, RPC_DEADLINE_MS, waitForProbeOutput } from "../../scripts/checks/packed-shared.ts";
import { buildPackedInstallSpec, validateToolProbe } from "../../scripts/lib/packed-shared.ts";
import type { TrackedChildProcess } from "../../scripts/lib/process-tree.ts";

const PACKAGE_NAME = "@yandy0725/pi-subagents";

describe("buildPackedInstallSpec", () => {
	it.each([
		["POSIX absolute path", "/tmp/pi-packed-shared/yandy0725-pi-subagents-1.1.0.tgz"],
		[
			"Windows drive-letter path with backslashes",
			String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\yandy0725-pi-subagents-1.1.0.tgz`,
		],
		[
			"path containing a tilde",
			String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\pi-packed-shared\yandy0725-pi-subagents-1.1.0.tgz`,
		],
		["path containing a space", "/tmp/pi packed shared/yandy0725-pi-subagents-1.1.0.tgz"],
		["non-ASCII path", "/tmp/共享包/发布物-1.1.0.tgz"],
	])("keeps the package name and native path for %s", (_description, tarballPath) => {
		const spec = buildPackedInstallSpec(PACKAGE_NAME, tarballPath);

		expect(spec).toBe(`npm:${PACKAGE_NAME}@file:${tarballPath}`);
		expect(spec).toContain(PACKAGE_NAME);
		expect(spec).not.toMatch(/%[\dA-Fa-f]{2}/);
	});
});

/** 隔离安装树里某个包的目录（POSIX 形式）。 */
const INSTALL_DIR = `/tmp/pi-packed-shared-agent/npm/node_modules/${PACKAGE_NAME}`;

/** probe 扩展写到临时文件的形状：只有工具名与 `sourceInfo.path`。 */
function probePayload(entries: unknown[]): Record<string, unknown> {
	return { tools: entries };
}

describe("validateToolProbe", () => {
	it("accepts every expected tool from inside the isolated install", () => {
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR)).toEqual([]);
	});

	it("reports an expected tool the installed extension did not register", () => {
		const payload = probePayload([{ name: "other_tool", path: `${INSTALL_DIR}/index.ts` }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("describe_image");
		expect(problems[0]).toContain("没有注册");
	});

	it("reports a tool loaded from outside the isolated install", () => {
		const payload = probePayload([{ name: "describe_image", path: "/home/user/.pi/agent/extensions/vision.ts" }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("describe_image");
		expect(problems[0]).toContain("/home/user/.pi/agent/extensions/vision.ts");
	});

	it.each([
		["a non-object payload", "not json object"],
		["an array payload", [{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }]],
		["a payload without a tools array", { tools: "describe_image" }],
	])("rejects %s", (_description, payload) => {
		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
	});

	it("accepts unrelated tools that carry no source path", () => {
		// 宿主/内置工具（或未来去掉 sourceInfo 的 Pi 版本）没有 path，不应把健康的安装判红。
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }, { name: "bash" }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR)).toEqual([]);
	});

	it("reports an expected tool whose source path is missing", () => {
		// 期望工具没有来源路径时无法证明它由安装目录中的扩展注册，仍须判失败。
		const payload = probePayload([{ name: "describe_image" }]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("describe_image");
		expect(problems[0]).toContain("来源路径");
	});

	it("rejects probe entries without a usable tool name", () => {
		const payload = probePayload([
			"describe_image",
			{ name: "" },
			{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` },
		]);

		const problems = validateToolProbe(payload, ["describe_image"], INSTALL_DIR);

		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain("name");
	});

	it("compares Windows paths case-insensitively without accepting a sibling prefix", () => {
		const installDir = String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\agent\npm\node_modules\@yandy0725\pi-vision-tools`;
		const sameTree = probePayload([{ name: "describe_image", path: `${installDir.toUpperCase()}\\index.ts` }]);
		const sibling = probePayload([
			{
				name: "describe_image",
				path: String.raw`C:\Users\runneradmin\AppData\Local\Temp\pi-packed-shared\agent\npm\node_modules\@yandy0725\pi-vision-tools-evil\index.ts`,
			},
		]);

		expect(validateToolProbe(sameTree, ["describe_image"], installDir, "win32")).toEqual([]);
		expect(validateToolProbe(sibling, ["describe_image"], installDir, "win32")).toHaveLength(1);
	});

	it("does not accept a sibling prefix on POSIX paths", () => {
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}-evil/index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR, "linux")).toHaveLength(1);
	});

	it("rejects a .. sibling after normalizing POSIX paths", () => {
		const payload = probePayload([{ name: "describe_image", path: `${INSTALL_DIR}/../outside/index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR, "linux")).toHaveLength(1);
	});

	it("does not treat backslashes as path separators on POSIX", () => {
		// 反斜杠属于路径段字面量；改写成 `/` 会把一个树外 sibling 错认成树内路径。
		const payload = probePayload([{ name: "describe_image", path: String.raw`${INSTALL_DIR}\..\outside\index.ts` }]);

		expect(validateToolProbe(payload, ["describe_image"], INSTALL_DIR, "linux")).toHaveLength(1);
	});

	it("rejects a .. sibling after normalizing Windows paths", () => {
		const installDir = String.raw`C:\Temp\agent\npm\node_modules\@yandy0725\pi-vision-tools`;
		const payload = probePayload([
			{ name: "describe_image", path: String.raw`C:\Temp\agent\npm\node_modules\@yandy0725\pi-vision-tools\..\pi-vision-tools-evil\index.ts` },
		]);

		expect(validateToolProbe(payload, ["describe_image"], installDir, "win32")).toHaveLength(1);
	});
});

/** 假子进程：`waitForProbeOutput` 只用到 `exit`/`error` 事件、`off` 与 `exitCode`。 */
function fakeChild(): EventEmitter & { exitCode: number | null } {
	return Object.assign(new EventEmitter(), { exitCode: null as number | null });
}

describe("waitForProbeOutput", () => {
	/** 每个用例一个临时目录：probe 输出文件的真实落点，结束即删。 */
	function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
		const dir = mkdtempSync(join(tmpdir(), "pi-packed-shared-wait-"));
		return run(dir).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
	}

	it("reports a spawn error instead of letting the child emitter throw", async () => {
		// spawnTracked 不挂 error 监听：ENOENT/EACCES 若不在这里转成失败，会变成未捕获异常并跳过清理。
		await withTempDir(async (dir) => {
			const child = fakeChild();
			const promise = waitForProbeOutput(child as unknown as TrackedChildProcess, join(dir, "tool-probe.json"), () => ({
				stdout: "",
				stderr: "spawn pnpm ENOENT",
			}));
			setTimeout(() => child.emit("error", new Error("spawn pnpm ENOENT")), 0);

			await expect(promise).rejects.toThrow(/探针进程启动失败/);
			await expect(promise).rejects.toThrow(/ENOENT/);
		});
	});

	it("fails with stderr when the probe exits before writing its output", async () => {
		await withTempDir(async (dir) => {
			const child = fakeChild();
			const promise = waitForProbeOutput(child as unknown as TrackedChildProcess, join(dir, "tool-probe.json"), () => ({
				stdout: "",
				stderr: "扩展加载失败：boom",
			}));
			setTimeout(() => {
				child.exitCode = 3;
				child.emit("exit", 3, null);
			}, 0);

			await expect(promise).rejects.toThrow(/在写出工具清单前退出（code 3）：\n扩展加载失败：boom/);
		});
	});

	it("re-reads the probe output once before declaring the exit a failure", async () => {
		// output() 正好在「首次读文件」与「退出前的补读」之间被调用：在这里落盘，
		// 模拟 probe 写完文件立即退出，不能被误判成没写出。
		await withTempDir(async (dir) => {
			const probeOutput = join(dir, "tool-probe.json");
			const payload = { tools: [{ name: "describe_image", path: `${INSTALL_DIR}/index.ts` }] };
			let written = false;
			const output = (): { stdout: string; stderr: string } => {
				if (!written) {
					written = true;
					writeFileSync(probeOutput, JSON.stringify(payload), "utf8");
				}
				return { stdout: "", stderr: "" };
			};
			const child = fakeChild();
			child.exitCode = 0;

			await expect(waitForProbeOutput(child as unknown as TrackedChildProcess, probeOutput, output)).resolves.toEqual(
				payload,
			);
		});
	});

	it("fails once the deadline passes without any output", async () => {
		await withTempDir(async (dir) => {
			const child = fakeChild();
			vi.useFakeTimers();
			try {
				const settled = waitForProbeOutput(child as unknown as TrackedChildProcess, join(dir, "tool-probe.json"), () => ({
					stdout: "",
					stderr: "still starting",
				})).catch((error: unknown) => error);
				await vi.advanceTimersByTimeAsync(RPC_DEADLINE_MS + PROBE_POLL_INTERVAL_MS);
				const error = await settled;

				expect(error).toBeInstanceOf(Error);
				expect((error as Error).message).toContain("没有写出工具清单");
				expect((error as Error).message).toContain("still starting");
			} finally {
				vi.useRealTimers();
			}
		});
	});
});
