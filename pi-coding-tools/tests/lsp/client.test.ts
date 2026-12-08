import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { detectHost, hostFor, type Host } from "@yandy0725/pi-shared/host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LspClient, launchCommand, type LspClientDeps } from "../../src/lsp/client";
import type { ServerDef } from "../../src/lsp/servers";

const fakeServerPath = join(import.meta.dirname, "fixtures/fake-lsp-server.mjs");
const fakeServer: ServerDef = {
	id: "fake",
	command: ["node", fakeServerPath],
	extensions: [".ts"],
	languageId: "typescript",
	installHint: "fake",
};

/** 假子进程：LspClient 只碰 stdin/stdout、pid、kill 与事件。 */
class FakeChild extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	pid: number | undefined = undefined;
	kill = vi.fn();
}

// 假子进程的单位用例不得发出真实信号：stop() 按 proc.pid 杀整棵进程树，假 pid 会撞上真实进程或
// 进程组。把 treeKill 覆盖为失败后 killTree 一律回退 child.kill(signal)，断言仍落在假子进程上。
const inertHost: Host = { ...detectHost(), treeKill: () => false };

/** 把假子进程接到 LspClient 的 spawnFn 上；事件都异步发出，模拟真实 spawn。 */
function clientWithChild(child: FakeChild, emit: () => void): LspClient {
	// 假子进程只有 LspClient 真正碰到的几个成员，整体按 spawnFn 的形状做一次转换。
	const spawnFn = (() => {
		setImmediate(emit);
		return child;
	}) as unknown as NonNullable<LspClientDeps["spawnFn"]>;
	return new LspClient(root, fakeServer, { host: inertHost, spawnFn });
}

describe("launchCommand", () => {
	it("keeps a POSIX path as the executable and passes the rest as arguments", () => {
		const launch = launchCommand(hostFor("linux"), ["/opt/srv", "--stdio"]);
		expect(launch.file).toBe("/opt/srv");
		expect(launch.args).toEqual(["--stdio"]);
	});

	it("runs a Windows .cmd shim through the command interpreter", () => {
		const launch = launchCommand(hostFor("win32"), ["C:\\Tools\\srv.cmd", "--stdio"]);
		expect(launch.file).toBe(process.env.ComSpec ?? "cmd.exe");
		expect(launch.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
	});
});

describe("LspClient spawn handling", () => {
	it("rejects start() when the server fails to spawn", async () => {
		const child = new FakeChild();
		const client = clientWithChild(child, () => child.emit("error", new Error("spawn ENOENT")));

		await expect(client.start()).rejects.toThrow("ENOENT");
		expect(client.isAlive()).toBe(false);
	});

	it("a later spawn error marks the client dead", async () => {
		const child = new FakeChild();
		const client = clientWithChild(child, () => child.emit("spawn"));

		await client.start();
		expect(client.isAlive()).toBe(true);

		child.emit("error", new Error("EPIPE"));
		expect(client.isAlive()).toBe(false);
	});

	it("releases the connection when the server errors without exiting", async () => {
		const child = new FakeChild();
		const client = clientWithChild(child, () => child.emit("spawn"));
		await client.start();
		expect(client.isAlive()).toBe(true);

		child.emit("error", new Error("EPIPE"));
		expect(client.isAlive()).toBe(false);

		// 只有 error、没有 exit：连接已在常驻监听里释放，stop() 不会卡在等不到响应的 shutdown 上。
		await expect(client.stop()).resolves.toBeUndefined();
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
	});

	it("stop() is safe after the server has exited", async () => {
		const child = new FakeChild();
		// 假 pid 只用来走「有 pid」这条路；inertHost 让 killTree 不会真的去动它。
		child.pid = 4242;
		const client = clientWithChild(child, () => child.emit("spawn"));

		await client.start();
		child.emit("exit", 1, null);
		// 服务器已退出：stdout 关闭，连接随之关闭，shutdown 请求不再可能等到响应。
		await new Promise<void>((resolve) => {
			child.stdout.once("close", () => resolve());
			child.stdout.destroy();
		});

		await expect(client.stop()).resolves.toBeUndefined();
		expect(client.isAlive()).toBe(false);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
	});
});

let root: string;
let client: LspClient;
let sampleFile: string;

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "lsp-client-"));
	sampleFile = join(root, "sample.ts");
	writeFileSync(
		sampleFile,
		"class UserService {\n  findById(id) { return null; }\n}\nconst u = new UserService();\nu.findById('1');\n",
	);
	client = new LspClient(root, fakeServer);
	await client.start();
	await client.initialize();
});

afterAll(async () => {
	await client.stop();
	// Windows 上被 kill 的子进程（cwd 在 root 内）退出有延迟，立即删除会 EBUSY
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("LspClient end-to-end (fake server)", () => {
	it("documentSymbols returns tree", async () => {
		const syms = await client.documentSymbols(sampleFile);
		expect(syms.length).toBeGreaterThan(0);
		const cls = syms.find((s) => "name" in s && s.name === "UserService");
		expect(cls).toBeDefined();
		expect(cls && "children" in cls && cls.children?.length).toBe(1);
	});

	it("hover returns contents", async () => {
		const h = await client.hover(sampleFile, 2, 6);
		expect(h).not.toBeNull();
	});

	it("definition returns location", async () => {
		const def = await client.definition(sampleFile, 4, 2);
		expect(def).not.toBeNull();
	});

	it("references returns array", async () => {
		const refs = await client.references(sampleFile, 2, 6);
		expect(Array.isArray(refs) ? refs.length : 0).toBeGreaterThan(0);
	});

	function readCounts(): { didOpen: number; didClose: number } {
		return JSON.parse(readFileSync(join(root, ".lsp-counts.json"), "utf-8"));
	}

	it("re-opens file with didClose+didOpen when mtime changes", async () => {
		// First call → didOpen
		await client.documentSymbols(sampleFile);
		const c1 = readCounts();
		expect(c1.didOpen).toBe(1);
		expect(c1.didClose).toBe(0);

		// Bump mtime so the client sees a change
		const future = Date.now() / 1000 + 10;
		utimesSync(sampleFile, future, future);

		// Second call → triggers didClose + didOpen (mtime refresh)
		await client.documentSymbols(sampleFile);
		const c2 = readCounts();
		expect(c2.didClose).toBe(1);
		expect(c2.didOpen).toBe(2);
	});

	it("does NOT re-open when mtime is unchanged (skip readFileSync path)", async () => {
		// Capture counts before the unchanged-mtime call
		const before = readCounts();
		// Call again without touching mtime → should be a no-op (no didOpen/didClose)
		await client.documentSymbols(sampleFile);
		const after = readCounts();
		expect(after.didOpen).toBe(before.didOpen);
		expect(after.didClose).toBe(before.didClose);
	});

	it("isAlive true after start", () => {
		expect(client.isAlive()).toBe(true);
	});
});
