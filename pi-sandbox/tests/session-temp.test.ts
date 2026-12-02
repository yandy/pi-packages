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
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createSessionTemp,
	SESSION_TEMP_ENV_VARS,
	SESSION_TEMP_MAX_AGE_MS,
	SessionTempError,
	sessionTempBaseDir,
	sessionTempEnv,
	sessionTempKey,
} from "../src/session-temp";

// Windows 上建 symlink 需特权、mode 位无意义：这两类用例只在 POSIX 上跑。
const isWin32 = process.platform === "win32";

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

const modeOf = (path: string) => statSync(path).mode & 0o777;
const entriesOf = (path: string) => readdirSync(path).sort();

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
	it("keeps word characters, dots and dashes and folds everything else into _", () => {
		expect(sessionTempKey("01a23702-55dd_7692.bf4e", 1)).toBe("01a23702-55dd_7692.bf4e");
		expect(sessionTempKey("a/b\\c:d e/f", 1)).toBe("a_b_c_d_e_f");
	});
	it("caps the key at 100 characters", () => {
		expect(sessionTempKey("x".repeat(300), 1)).toHaveLength(100);
	});
	it("falls back to process-<pid> without a session id", () => {
		expect(sessionTempKey(null, 4242)).toBe("process-4242");
	});
	it("never yields a key that starts with a dot (the marker namespace stays separate)", () => {
		expect(sessionTempKey(".hidden", 1)).toBe("_hidden");
		expect(sessionTempKey("///", 1)).toBe("_");
	});
});

describe("sessionTempBaseDir", () => {
	it("is per-user on POSIX and unnamed on win32, both under os.tmpdir()", () => {
		const user = process.getuid?.() ?? "user";
		expect(sessionTempBaseDir("linux")).toBe(join(tmpdir(), `pi-sandbox-${user}`));
		expect(sessionTempBaseDir("darwin")).toBe(join(tmpdir(), `pi-sandbox-${user}`));
		expect(sessionTempBaseDir("win32")).toBe(join(tmpdir(), "pi-sandbox"));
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
		expect(st.path("sess-1")).toBe(join(base, "sess-1"));
		expect(st.path(null)).toBe(join(base, `process-${process.pid}`));
		expect(existsSync(base)).toBe(false);
	});
});

describe("ensure", () => {
	it("creates the base dir and the session dir, with the pid marker as a sibling of the dir", () => {
		const st = createSessionTemp({ _baseDir: base });
		expect(st.ensure("sess-1")).toBe(join(base, "sess-1"));
		expect(lstatSync(base).isDirectory() && !lstatSync(base).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(base, "sess-1")).isDirectory()).toBe(true);
		expect(readFileSync(join(base, ".sess-1.pid"), "utf-8")).toBe(String(process.pid));
		expect(existsSync(join(base, "sess-1", ".sess-1.pid"))).toBe(false);
		expect(entriesOf(base)).toEqual([".sess-1.pid", "sess-1"]);
	});
	it.skipIf(isWin32)("creates both with mode 0700", () => {
		const st = createSessionTemp({ _baseDir: base });
		st.ensure("sess-1");
		expect(modeOf(base)).toBe(0o700);
		expect(modeOf(join(base, "sess-1"))).toBe(0o700);
	});
	it("is idempotent and refreshes the marker mtime on every call", () => {
		const st = createSessionTemp({ _baseDir: base });
		st.ensure("sess-1");
		const marker = join(base, ".sess-1.pid");
		const old = new Date(Date.now() - SESSION_TEMP_MAX_AGE_MS - 1000);
		utimesSync(marker, old, old);
		st.ensure("sess-1");
		expect(statSync(marker).mtimeMs).toBeGreaterThan(old.getTime());
		expect(entriesOf(base)).toEqual([".sess-1.pid", "sess-1"]);
	});
	it("re-creates a session dir the confined command deleted", () => {
		const st = createSessionTemp({ _baseDir: base });
		const root = st.ensure("sess-1");
		rmSync(root, { recursive: true, force: true });
		expect(st.ensure("sess-1")).toBe(root);
		expect(lstatSync(root).isDirectory()).toBe(true);
	});
});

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
		expect(entriesOf(base)).toEqual([".live.pid", "live"]);
	});
	it("keeps a live session whose marker is fresh", () => {
		mkdirSync(base);
		plant("alive", { pid: process.pid });
		createSessionTemp({ _baseDir: base, _isAlive: () => true }).ensure("live");
		expect(entriesOf(base)).toEqual([".alive.pid", ".live.pid", "alive", "live"]);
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
		expect(entriesOf(base)).toEqual([".live.pid", "live"]);
	});
	it("keeps a fresh live marker whose dir does not exist yet (another process mid-creation)", () => {
		mkdirSync(base);
		writeFileSync(join(base, ".starting.pid"), String(process.pid));
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(entriesOf(base)).toEqual([".live.pid", ".starting.pid", "live"]);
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
	it.skipIf(isWin32)("refuses a symlinked base dir and writes nothing behind it", () => {
		const real = mkdtempSync(join(dir, "real-"));
		symlinkSync(real, base);
		expect(() => createSessionTemp({ _baseDir: base }).ensure("s")).toThrow(SessionTempError);
		expect(readdirSync(real)).toEqual([]);
	});
	it("refuses a base dir that is a regular file", () => {
		writeFileSync(base, "x");
		expect(() => createSessionTemp({ _baseDir: base }).ensure("s")).toThrow(SessionTempError);
		expect(readFileSync(base, "utf-8")).toBe("x");
	});
	it.skipIf(isWin32)("refuses a session dir that was replaced by a symlink", () => {
		const st = createSessionTemp({ _baseDir: base });
		const root = st.ensure("s");
		rmSync(root, { recursive: true, force: true });
		symlinkSync(dir, root);
		expect(() => st.ensure("s")).toThrow(SessionTempError);
		expect(lstatSync(root).isSymbolicLink()).toBe(true);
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
		createSessionTemp({ _baseDir: base }).ensure("live");
		expect(existsSync(join(base, "me"))).toBe(true);
		expect(existsSync(join(base, "gone"))).toBe(false);
	});
});
