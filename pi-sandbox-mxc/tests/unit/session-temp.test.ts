import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSessionTemp,
	SESSION_TEMP_ENV_VARS,
	SESSION_TEMP_MAX_AGE_MS,
	SessionTempError,
	sessionTempBaseDir,
	sessionTempEnv,
	sessionTempKey,
} from "../../src/session-temp";

let dir: string;
/** 注入的基目录：用例开始时尚不存在，由 ensure 创建。 */
let base: string;
beforeEach(() => {
	dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sess-")));
	base = join(dir, "base");
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const entriesOf = (path: string) => readdirSync(path).sort();
const sessionEntries = (...sessionIds: string[]) =>
	sessionIds.flatMap((sessionId) => {
		const key = sessionTempKey(sessionId);
		return [`.${key}.pid`, key];
	}).sort();

/** 摆一个既有会话目录，可带 pid 标记与标记年龄。 */
function plant(key: string, options: { pid?: number; ageMs?: number } = {}): void {
	mkdirSync(join(base, key));
	writeFileSync(join(base, key, "f.txt"), "x");
	if (options.pid === undefined) return;
	const marker = join(base, `.${key}.pid`);
	writeFileSync(marker, String(options.pid));
	if (options.ageMs !== undefined) {
		const at = new Date(Date.now() - options.ageMs);
		utimesSync(marker, at, at);
	}
}

describe("sessionTempKey", () => {
	it("keeps a readable sanitized prefix and appends a hash of the full raw id", () => {
		expect(sessionTempKey("01a23702-55dd_7692.bf4e", 1)).toMatch(
			/^01a23702-55dd_7692\.bf4e-[0-9a-f]{64}$/u,
		);
		expect(sessionTempKey("a/b\\c:d e/f", 1)).toMatch(/^a_b_c_d_e_f-[0-9a-f]{64}$/u);
		expect(sessionTempKey("a/b", 1)).not.toBe(sessionTempKey("a\\b", 1));
	});
	it("caps the readable prefix at 100 characters before appending the full SHA-256", () => {
		const key = sessionTempKey("x".repeat(300), 1);
		expect(key.slice(0, 100)).toBe("x".repeat(100));
		expect(key.slice(100)).toMatch(/^-[0-9a-f]{64}$/u);
	});
	it("falls back to process-<pid> without a session id", () => {
		expect(sessionTempKey(null, 4242)).toBe("process-4242");
	});
	it("never yields a key that starts with a dot (the marker namespace stays separate)", () => {
		expect(sessionTempKey(".hidden", 1)).toMatch(/^_hidden-[0-9a-f]{64}$/u);
		expect(sessionTempKey("///", 1)).toMatch(/^_[-][0-9a-f]{64}$/u);
	});
});

describe("sessionTempBaseDir", () => {
	it("uses the MXC namespace under os.tmpdir(), per-user on POSIX and unnamed on win32", () => {
		const uid = process.getuid?.() ?? 0;
		expect(sessionTempBaseDir("linux")).toBe(join(tmpdir(), `pi-sandbox-mxc-${uid}`));
		expect(sessionTempBaseDir("darwin")).toBe(join(tmpdir(), `pi-sandbox-mxc-${uid}`));
		expect(sessionTempBaseDir("win32")).toBe(join(tmpdir(), "pi-sandbox-mxc"));
		expect(sessionTempBaseDir()).toContain("pi-sandbox-mxc");
	});
});

describe("sessionTempEnv", () => {
	it("points TMPDIR, TMP and TEMP at the root", () => {
		expect(SESSION_TEMP_ENV_VARS).toEqual(["TMPDIR", "TMP", "TEMP"]);
		expect(sessionTempEnv("/sessions/s-1")).toEqual({ TMPDIR: "/sessions/s-1", TMP: "/sessions/s-1", TEMP: "/sessions/s-1" });
	});
});

describe("path", () => {
	it("derives <base>/<key> without touching the filesystem", () => {
		const st = createSessionTemp({ _baseDir: base });
		expect(st.path("sess-1")).toBe(join(base, sessionTempKey("sess-1")));
		expect(st.path(null)).toBe(join(base, `process-${process.pid}`));
		expect(existsSync(base)).toBe(false);
	});
});

describe("ensure", () => {
	it("creates the base dir and the session dir, with the pid marker as a sibling of the dir", () => {
		const st = createSessionTemp({ _baseDir: base });
		const key = sessionTempKey("sess-1");
		expect(st.ensure("sess-1")).toBe(join(base, key));
		expect(lstatSync(base).isDirectory() && !lstatSync(base).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(base, key)).isDirectory()).toBe(true);
		expect(readFileSync(join(base, `.${key}.pid`), "utf-8")).toBe(String(process.pid));
		expect(existsSync(join(base, key, `.${key}.pid`))).toBe(false);
		expect(entriesOf(base)).toEqual(sessionEntries("sess-1"));
	});
	it("is idempotent and refreshes the marker mtime on every call", () => {
		const st = createSessionTemp({ _baseDir: base });
		st.ensure("sess-1");
		const marker = join(base, `.${sessionTempKey("sess-1")}.pid`);
		const old = new Date(Date.now() - SESSION_TEMP_MAX_AGE_MS - 1000);
		utimesSync(marker, old, old);
		st.ensure("sess-1");
		expect(statSync(marker).mtimeMs).toBeGreaterThan(old.getTime());
		expect(entriesOf(base)).toEqual(sessionEntries("sess-1"));
	});
	it("re-creates a session dir the confined command deleted", () => {
		const st = createSessionTemp({ _baseDir: base });
		const root = st.ensure("sess-1");
		rmSync(root, { recursive: true, force: true });
		expect(st.ensure("sess-1")).toBe(root);
		expect(lstatSync(root).isDirectory()).toBe(true);
	});
	it("gives raw session ids with the same sanitized prefix distinct roots and cleanup ownership", () => {
		const first = createSessionTemp({ _baseDir: base });
		const second = createSessionTemp({ _baseDir: base });
		const rootA = first.ensure("a/b");
		writeFileSync(join(rootA, "active.txt"), "session A");
		const rootB = second.ensure("a\\b");

		expect(rootB).not.toBe(rootA);
		second.dispose();
		expect(readFileSync(join(rootA, "active.txt"), "utf-8")).toBe("session A");
		expect(existsSync(rootB)).toBe(false);
		first.dispose();
		expect(existsSync(rootA)).toBe(false);
	});
});

describe("reload retention and namespace isolation", () => {
	it("a replacement instance keeps the previous instance's session when it was not disposed", () => {
		const first = createSessionTemp({ _baseDir: base });
		const root = first.ensure("sess-reload");
		writeFileSync(join(root, "kept.txt"), "keep");

		// /reload constructs a new extension instance without calling session shutdown on the old one.
		const reloaded = createSessionTemp({ _baseDir: base });
		expect(reloaded.ensure("sess-reload")).toBe(root);
		expect(readFileSync(join(root, "kept.txt"), "utf-8")).toBe("keep");
		reloaded.dispose();
	});

	it("never reads or sweeps unrelated temp roots", () => {
		const uid = process.getuid?.() ?? 0;
		const unrelatedBase = join(dir, `unrelated-sandbox-${uid}`);
		const mxcBase = join(dir, `pi-sandbox-mxc-${uid}`);
		mkdirSync(unrelatedBase);
		plantIn(unrelatedBase, "old", 999_999);

		const st = createSessionTemp({ _baseDir: mxcBase, _isAlive: () => false });
		st.ensure("live");

		expect(existsSync(join(unrelatedBase, "old"))).toBe(true);
		expect(existsSync(join(unrelatedBase, ".old.pid"))).toBe(true);
		expect(existsSync(join(mxcBase, sessionTempKey("live")))).toBe(true);
		st.dispose();
	});
});

function plantIn(root: string, key: string, pid: number): void {
	mkdirSync(join(root, key));
	writeFileSync(join(root, key, "keep.txt"), "keep");
	writeFileSync(join(root, `.${key}.pid`), String(pid));
}

describe("dispose", () => {
	it("removes every session dir this instance ensured with its marker, and leaves other sessions alone", () => {
		const st = createSessionTemp({ _baseDir: base });
		mkdirSync(base);
		plant("other", { pid: process.pid });
		st.ensure("a");
		st.ensure("b");
		st.dispose();
		expect(entriesOf(base)).toEqual([".other.pid", "other"]);
		expect(() => st.dispose()).not.toThrow();
	});
});

describe("sweep on the first ensure of an instance", () => {
	it("removes a session whose pid is dead", () => {
		mkdirSync(base);
		plant("dead", { pid: 999_999 });
		const st = createSessionTemp({ _baseDir: base, _isAlive: () => false });
		st.ensure("live");
		expect(entriesOf(base)).toEqual(sessionEntries("live"));
	});
	it("keeps a live session whose marker is fresh", () => {
		mkdirSync(base);
		plant("alive", { pid: process.pid });
		createSessionTemp({ _baseDir: base, _isAlive: () => true }).ensure("live");
		expect(entriesOf(base)).toEqual([".alive.pid", "alive", ...sessionEntries("live")].sort());
	});
	it("removes a live session whose marker is older than 7 days", () => {
		mkdirSync(base);
		plant("stale", { pid: process.pid, ageMs: SESSION_TEMP_MAX_AGE_MS + 1000 });
		plant("recent", { pid: process.pid, ageMs: SESSION_TEMP_MAX_AGE_MS - 1000 });
		createSessionTemp({ _baseDir: base, _isAlive: () => true }).ensure("live");
		expect(existsSync(join(base, "stale"))).toBe(false);
		expect(existsSync(join(base, ".stale.pid"))).toBe(false);
		expect(existsSync(join(base, "recent"))).toBe(true);
	});
	it("removes a session dir without a marker and an unparseable marker", () => {
		mkdirSync(base);
		mkdirSync(join(base, "nomarker"));
		writeFileSync(join(base, ".orphan.pid"), "not-a-pid");
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(entriesOf(base)).toEqual(sessionEntries("live"));
	});
	it("keeps a fresh live marker whose dir does not exist yet (another process mid-creation)", () => {
		mkdirSync(base);
		writeFileSync(join(base, ".starting.pid"), String(process.pid));
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(entriesOf(base)).toEqual([".starting.pid", ...sessionEntries("live")].sort());
	});
	it("sweeps once per instance: a session that dies later is kept until the next instance", () => {
		let alive = true;
		mkdirSync(base);
		plant("other", { pid: 4242 });
		const st = createSessionTemp({ _baseDir: base, _isAlive: () => alive });
		st.ensure("a");
		alive = false;
		st.ensure("b");
		expect(existsSync(join(base, "other"))).toBe(true);
		createSessionTemp({ _baseDir: base, _isAlive: () => false }).ensure("c");
		expect(existsSync(join(base, "other"))).toBe(false);
	});
	it("a new process adopting a dead session's dir replaces its marker and leaves no staging file", () => {
		mkdirSync(base);
		// 重启后旧 pid 被另一个活进程复用：清扫不会碰它，由 ensure 原子替换标记后接管。
		plant(sessionTempKey("adopted"), { pid: process.ppid });
		createSessionTemp({ _baseDir: base }).ensure("adopted");
		expect(readFileSync(join(base, `.${sessionTempKey("adopted")}.pid`), "utf-8")).toBe(String(process.pid));
		expect(existsSync(join(base, sessionTempKey("adopted"), "f.txt"))).toBe(true);
		expect(entriesOf(base)).toEqual(sessionEntries("adopted"));
	});
	it("sweeps staging files left by a dead process and keeps a live one's", () => {
		mkdirSync(base);
		writeFileSync(join(base, ".a.pid.999999.tmp"), "999999");
		writeFileSync(join(base, `.b.pid.${process.pid}.tmp`), String(process.pid));
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(existsSync(join(base, ".a.pid.999999.tmp"))).toBe(false);
		expect(existsSync(join(base, `.b.pid.${process.pid}.tmp`))).toBe(true);
	});
	it("ignores entries that are neither a session dir nor a marker", () => {
		mkdirSync(base);
		writeFileSync(join(base, "README.txt"), "x");
		mkdirSync(join(base, ".hidden"));
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(existsSync(join(base, "README.txt"))).toBe(true);
		expect(existsSync(join(base, ".hidden"))).toBe(true);
	});
});

describe("fail-closed", () => {
	it("does not rewrite an existing marker in place when atomic rename fails", async () => {
		mkdirSync(base);
		plant(sessionTempKey("taken"), { pid: 4242 });
		const marker = join(base, `.${sessionTempKey("taken")}.pid`);
		const markerMtime = statSync(marker).mtimeMs;
		vi.resetModules();
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			return {
				...actual,
				renameSync: () => {
					throw Object.assign(new Error("simulated rename failure"), { code: "EPERM" });
				},
			};
		});
		try {
			const {
				createSessionTemp: withRenameFailure,
				SessionTempError: RenameFailureError,
			} = await import("../../src/session-temp");
			const st = withRenameFailure({ _baseDir: base, _isAlive: () => true });
			// ensure 是命令与文件操作的前置门：发布标记失败必须让调用方拿不到可用 temp 根。
			expect(() => st.ensure("taken")).toThrow(RenameFailureError);
			expect(readFileSync(marker, "utf-8")).toBe("4242");
			expect(statSync(marker).mtimeMs).toBe(markerMtime);
			expect(readFileSync(join(base, sessionTempKey("taken"), "f.txt"), "utf-8")).toBe("x");
			expect(existsSync(`${marker}.${process.pid}.tmp`)).toBe(false);
			expect(entriesOf(base)).toEqual(sessionEntries("taken"));
		} finally {
			vi.doUnmock("node:fs");
			vi.resetModules();
		}
	});

	it("refuses a base dir that is a regular file", () => {
		writeFileSync(base, "x");
		expect(() => createSessionTemp({ _baseDir: base }).ensure("s")).toThrow(SessionTempError);
		expect(readFileSync(base, "utf-8")).toBe("x");
	});
	it("refuses a base directory owned by another uid", () => {
		mkdirSync(base);
		const actualUid = statSync(base).uid;
		expect(() => createSessionTemp({ _baseDir: base, _uid: actualUid + 1 }).ensure("s")).toThrow(SessionTempError);
		expect(existsSync(join(base, "s"))).toBe(false);
	});
	it("names the path and says that nothing was executed", () => {
		writeFileSync(base, "x");
		let message = "";
		try {
			createSessionTemp({ _baseDir: base }).ensure("s");
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain(`sandbox: cannot prepare the session temp dir ${base}:`);
		expect(message).toContain("the command was NOT executed");
	});
});

describe("default pid liveness probe", () => {
	it("treats the current pid as alive and an implausible pid as dead", () => {
		mkdirSync(base);
		plant("me", { pid: process.pid });
		plant("gone", { pid: 2_147_483_646 });
		// 越界 pid：process.kill 对它抛 ERR_OUT_OF_RANGE 而不是 ESRCH，必须按「不存在」处理，否则残余永不清扫。
		plant("too-big", { pid: 2_147_483_648 });
		plant("absurd", { pid: Number.MAX_SAFE_INTEGER });
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(existsSync(join(base, "me"))).toBe(true);
		expect(existsSync(join(base, "gone"))).toBe(false);
		expect(existsSync(join(base, "too-big"))).toBe(false);
		expect(existsSync(join(base, "absurd"))).toBe(false);
	});
});

// spec §6 的并发面：另一个线程里的清扫方与一个正在被反复 ensure 的会话竞争。标记的刷新必须原子，
// 否则清扫方会在「已清空、尚未写入」的窗口读到空标记并删掉活跃会话的目录。
describe("concurrent sweep vs ensure", () => {
	it("a sweeper in another thread never deletes a session that is being ensured concurrently", async () => {
		mkdirSync(base);
		createSessionTemp({ _baseDir: base }).ensure("a");
		const workerFile = join(dir, "sweeper-race-worker.mjs");
		const moduleUrl = JSON.stringify(pathToFileURL(fileURLToPath(new URL("../../src/session-temp.ts", import.meta.url))).href);
		writeFileSync(
			workerFile,
			[
				'import { parentPort, workerData } from "node:worker_threads";',
				'import { readFileSync, writeFileSync } from "node:fs";',
				'import { join } from "node:path";',
				`import { createSessionTemp } from ${moduleUrl};`,
				"const sessionTemp = createSessionTemp({ _baseDir: workerData.base });",
				'	parentPort.postMessage({ started: true });',
				"try {",
				"	for (let i = 0; i < 4000; i++) {",
				'		const file = join(sessionTemp.ensure("a"), "payload.txt");',
				'		writeFileSync(file, "x");',
				'		readFileSync(file, "utf-8");',
				"	}",
				'	parentPort.postMessage({ ok: true });',
				"} catch (error) {",
				'	parentPort.postMessage({ ok: false, error: String(error) });',
				"}",
			].join("\n"),
		);
		let result: { ok: boolean; error?: string } | undefined;
		let started: () => void = () => {};
		const hasStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const worker = new Worker(pathToFileURL(workerFile), { workerData: { base } });
		let workerError: unknown;
		worker.on("message", (message: { started?: boolean; ok?: boolean; error?: string }) => {
			if (message.started) {
				started();
				return;
			}
			result = message as { ok: boolean; error?: string };
		});
		worker.on("error", (error) => {
			workerError = error;
		});
		// 清扫方必须与 worker 真正重叠：worker 启动（加载模块）需要时间，同步循环会在它开始前就跑完。
		await hasStarted;
		let sweeps = 0;
		while (result === undefined) {
			for (let i = 0; i < 100; i++) createSessionTemp({ _baseDir: base }).ensure("b"); // 每个新实例清扫一次
			sweeps += 100;
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		if (workerError !== undefined) throw workerError;
		expect(sweeps).toBeGreaterThan(0);
		expect(result, result?.error).toEqual({ ok: true });
		expect(existsSync(join(base, sessionTempKey("a"), "payload.txt"))).toBe(true);
	}, 60_000);
});
