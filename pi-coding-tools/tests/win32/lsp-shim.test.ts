import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LspClient } from "../../src/lsp/client";
import type { ServerDef } from "../../src/lsp/servers";

// tests/win32 只在 Windows 上跑（vitest.config.ts 的 platformExclude）：npm 安装的语言服务器
// 是 `.cmd` shim，不经 cmd.exe 就 spawn 不起来，这条用例验的就是整条启动/停止链路。
const shimPath = join(import.meta.dirname, "fixtures", "fake-lsp-server.cmd");
const COUNTS_FILE = ".lsp-counts.json";
const POLL_INTERVAL_MS = 10;
const WAIT_TIMEOUT_MS = 10_000;

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 服务器在 initialize 里写 pid；文件还没生成时只能轮询（读到的半个文件留到下一轮）。 */
async function readServerPid(root: string): Promise<number> {
	const file = join(root, COUNTS_FILE);
	const deadline = Date.now() + WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (existsSync(file)) {
			try {
				const counts = JSON.parse(readFileSync(file, "utf-8")) as { pid?: unknown };
				if (typeof counts.pid === "number") return counts.pid;
			} catch {}
		}
		await delay(POLL_INTERVAL_MS);
	}
	throw new Error(`timed out waiting for ${file}`);
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForExit(pid: number): Promise<void> {
	const deadline = Date.now() + WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (!isRunning(pid)) return;
		await delay(POLL_INTERVAL_MS);
	}
	throw new Error(`server process ${pid} is still running after stop()`);
}

it("runs a .cmd server shim end to end and leaves nothing running after stop", async () => {
	const root = mkdtempSync(join(tmpdir(), "lsp-shim-"));
	const sampleFile = join(root, "sample.ts");
	writeFileSync(sampleFile, "class UserService {\n  findById(id) { return null; }\n}\n");

	const server: ServerDef = {
		id: "fake-shim",
		command: [shimPath, "--stdio"],
		extensions: [".ts"],
		languageId: "typescript",
		installHint: "fake",
	};
	const client = new LspClient(root, server);
	try {
		await client.start();
		expect(client.isAlive()).toBe(true);

		// 服务器在 initialize 里才写 pid 文件，先握手再读它，否则只能等到超时。
		await client.initialize();

		const symbols = await client.documentSymbols(sampleFile);
		expect(symbols.length).toBeGreaterThan(0);

		const pid = await readServerPid(root);
		await client.stop();
		await waitForExit(pid);
	} finally {
		await client.stop().catch(() => {});
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}, 60_000);
