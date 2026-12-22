// POSIX-only session temp guarantees: mode bits and symlinks.
/**
 * The session temp cases that only hold on POSIX: `mode 0700` carries no meaning
 * on Windows and creating a symlink there needs a privilege. The platform
 * requirement is answered by this directory (Windows excludes `tests/posix/**`
 * in `vitest.config.ts`) instead of by a per-case guard.
 */
import {
	chmodSync,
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
import { createSessionTemp, SessionTempError, sessionTempKey } from "../../src/session-temp";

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

describe("ensure", () => {
	it("creates both with mode 0700", () => {
		const st = createSessionTemp({ _baseDir: base });
		st.ensure("sess-1");
		expect(modeOf(base)).toBe(0o700);
		expect(modeOf(join(base, sessionTempKey("sess-1")))).toBe(0o700);
	});
	it("refreshes an existing marker in place without rewriting its content", () => {
		// 就地 truncate 重写会留下「空标记」窗口：并发清扫方读到空内容即判失效并删掉活跃会话目录。
		// 把标记设为只读——任何重写都会 EACCES，而 utimes 刷新 mtime 不需要写权限。
		const st = createSessionTemp({ _baseDir: base });
		st.ensure("sess-1");
		const key = sessionTempKey("sess-1");
		const marker = join(base, `.${key}.pid`);
		chmodSync(marker, 0o400);
		const old = new Date(Date.now() - 1000);
		utimesSync(marker, old, old);
		expect(() => st.ensure("sess-1")).not.toThrow();
		expect(statSync(marker).mtimeMs).toBeGreaterThan(old.getTime());
		expect(readFileSync(marker, "utf-8")).toBe(String(process.pid));
		expect(entriesOf(base)).toEqual([`.${key}.pid`, key].sort()); // 没有遗留的临时文件
	});
});

describe("fail-closed", () => {
	it("refuses a symlinked base dir and writes nothing behind it", () => {
		const real = mkdtempSync(join(dir, "real-"));
		symlinkSync(real, base);
		expect(() => createSessionTemp({ _baseDir: base }).ensure("s")).toThrow(SessionTempError);
		expect(readdirSync(real)).toEqual([]);
	});
	it("never sweeps through a symlinked base dir: existing content behind it is untouched", () => {
		// world-writable /tmp 下的抢占：清扫必须发生在基目录校验**之后**，否则 readdir/rm 会沿 symlink
		// 进入攻击者选定的真实目录，删掉受害者有权删除的内容——即使 ensure 最终 fail-closed 也已造成损失。
		const real = mkdtempSync(join(dir, "real-"));
		mkdirSync(join(real, "victim"));
		writeFileSync(join(real, "victim", "keep.txt"), "keep");
		writeFileSync(join(real, ".victim.pid"), "999999"); // 死 pid：按清扫规则「应当」被删
		symlinkSync(real, base);
		expect(() => createSessionTemp({ _baseDir: base }).ensure("s")).toThrow(SessionTempError);
		expect(readdirSync(real).sort()).toEqual([".victim.pid", "victim"]);
		expect(readFileSync(join(real, "victim", "keep.txt"), "utf-8")).toBe("keep");
	});
	it("refuses a session dir that was replaced by a symlink", () => {
		const st = createSessionTemp({ _baseDir: base });
		const root = st.ensure("s");
		rmSync(root, { recursive: true, force: true });
		symlinkSync(dir, root);
		expect(() => st.ensure("s")).toThrow(SessionTempError);
		expect(lstatSync(root).isSymbolicLink()).toBe(true);
	});
});
