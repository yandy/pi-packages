import {
	chmodSync,
	lstatSync,
	mkdirSync,
	type Dirent,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 会话 temp 根（spec 2026-12-02）：每个会话一个的真实宿主目录，是 workspace-write 下唯一的 temp
 * 可写根，也是模型发起的命令进程的 TMPDIR / TMP / TEMP 取值。
 *
 * 本模块只负责目录本身——布局、安全创建、存活标记、清扫与 env 派生；授予由 runners / fence 完成
 * （都按真实路径授予，不做挂载映射），接线在 tools.ts，生命周期在 index.ts。
 *
 * 布局（spec §3）：
 *   <os.tmpdir()>/pi-sandbox-<uid>/<key>/   POSIX（/tmp 多用户共享，固定名会被首个用户独占或被抢占）
 *   <os.tmpdir()>/pi-sandbox/<key>/         win32（%TEMP% 已是每用户目录）
 *   <基目录>/.<key>.pid                     存活标记，位于会话目录**之外**——会话目录对受限命令可写，
 *                                            标记放在里面会被 `find $TMPDIR -delete` 一类命令删掉。
 */

/** 模型发起的命令进程里指向会话 temp 根的环境变量（spec §5）。 */
export const SESSION_TEMP_ENV_VARS = ["TMPDIR", "TMP", "TEMP"] as const;

/** 标记超过这个时长未刷新即清扫，即使 pid 仍存活——重启后 pid 会被其它进程复用（spec §6）。 */
export const SESSION_TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 会话 temp 目录无法准备：fail-closed，命令不执行。 */
export class SessionTempError extends Error {
	constructor(path: string, reason: string) {
		super(`sandbox: cannot prepare the session temp dir ${path}: ${reason} — the command was NOT executed.`);
		this.name = "SessionTempError";
	}
}

/**
 * 会话目录名：会话 id 中 `[^\w.-]` 折叠为 `_` 并截断到 100 字符；拿不到会话 id 时为 `process-<pid>`。
 * 结果永不以点开头：点开头的名字是标记（`.<key>.pid`）与清扫忽略项的命名空间。
 */
export function sessionTempKey(sessionId: string | null, pid: number = process.pid): string {
	if (sessionId === null) return `process-${pid}`;
	const key = sessionId.replace(/[^\w.-]+/g, "_").slice(0, 100);
	return key.replace(/^\.+/, (dots) => "_".repeat(dots.length)) || "session";
}

/** 基目录：跟随 pi 进程的 os.tmpdir()（内存盘还是磁盘沿用宿主的 temp 策略）。 */
export function sessionTempBaseDir(platform: string = process.platform): string {
	const user = process.getuid?.() ?? "user";
	return platform === "win32" ? join(tmpdir(), "pi-sandbox") : join(tmpdir(), `pi-sandbox-${user}`);
}

/** 子进程 env 的增量：三个变量都指向会话 temp 根，覆盖继承值。 */
export function sessionTempEnv(root: string): Record<(typeof SESSION_TEMP_ENV_VARS)[number], string> {
	return { TMPDIR: root, TMP: root, TEMP: root };
}

export interface SessionTempDeps {
	/** 测试注入（testing.md「参数注入」）：基目录；缺省 sessionTempBaseDir()。 */
	_baseDir?: string;
	/** 测试注入：pid 存活探测；缺省 process.kill(pid, 0)。 */
	_isAlive?: (pid: number) => boolean;
	/** 测试注入：当前时间（毫秒）；缺省 Date.now。 */
	_now?: () => number;
}

export interface SessionTemp {
	/** 计划路径 `<基目录>/<key>`；纯函数，不触碰文件系统。 */
	path(sessionId: string | null): string;
	/**
	 * 返回会话 temp 根。本实例首次调用先清扫残余；然后校验基目录、写存活标记、创建并校验会话目录
	 * （spec §4）。每次调用重写标记以刷新其 mtime。任一校验失败抛 SessionTempError。
	 */
	ensure(sessionId: string | null): string;
	/** 删除本实例 ensure 过的全部会话目录及其标记（尽力而为，失败静默，留给清扫）。 */
	dispose(): void;
}

/** `process.kill(pid, 0)`：ESRCH 表示进程不存在；EPERM 等表示存在但无权发信号，一律按存活处理。 */
function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function describe(error: unknown): string {
	const code = (error as NodeJS.ErrnoException).code;
	return code ?? (error instanceof Error ? error.message : String(error));
}

/** 标记里的 pid：只有正整数才是可用的存活依据；缺失、空白、非数字、0 或负数一律视为无效。 */
function readPid(marker: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(marker, "utf-8");
	} catch {
		return undefined;
	}
	const trimmed = text.trim();
	if (!/^\d+$/u.test(trimmed)) return undefined;
	const pid = Number(trimmed);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * 每个扩展实例（每个会话）一个：`created` 只记本实例 ensure 过的键，`dispose` 只删这些。
 * 不挂 globalThis——父子会话各自清理自己的目录，不需要跨实例共享状态。
 */
export function createSessionTemp(deps: SessionTempDeps = {}): SessionTemp {
	const baseDir = deps._baseDir ?? sessionTempBaseDir();
	const isAlive = deps._isAlive ?? defaultIsAlive;
	const now = deps._now ?? Date.now;
	const created = new Set<string>();
	let swept = false;

	const rootOf = (key: string): string => join(baseDir, key);
	const markerOf = (key: string): string => join(baseDir, `.${key}.pid`);

	/** 标记失效：缺失或不可解析、pid 已不存在、或超过 SESSION_TEMP_MAX_AGE_MS 未刷新。 */
	function isStale(marker: string): boolean {
		const pid = readPid(marker);
		if (pid === undefined || !isAlive(pid)) return true;
		try {
			return now() - statSync(marker).mtimeMs > SESSION_TEMP_MAX_AGE_MS;
		} catch {
			return true;
		}
	}

	function remove(path: string): void {
		try {
			rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			// 尽力而为：被占用的文件留给下一次清扫。
		}
	}

	/**
	 * 清扫（spec §6）只以标记为依据：会话目录的标记缺失或失效即删（先标记后目录）；没有目录的
	 * 标记同样按失效判定——存活且新鲜的标记属于另一个进程正在创建中的会话，不能动。
	 * 点开头的目录、既非目录也非标记的条目不是本模块的布局，一律不碰；symlink 不跟随。
	 */
	function sweep(): void {
		let entries: Dirent[];
		try {
			entries = readdirSync(baseDir, { withFileTypes: true });
		} catch {
			return; // 基目录尚不存在：没有残余
		}
		const sessionDirs = entries.filter((entry) => !entry.name.startsWith(".") && entry.isDirectory());
		for (const entry of sessionDirs) {
			const marker = markerOf(entry.name);
			if (!isStale(marker)) continue;
			remove(marker);
			remove(rootOf(entry.name));
		}
		const sessionDirNames = new Set(sessionDirs.map((entry) => entry.name));
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.startsWith(".") || !entry.name.endsWith(".pid")) continue;
			if (sessionDirNames.has(entry.name.slice(1, -".pid".length))) continue;
			const marker = join(baseDir, entry.name);
			if (isStale(marker)) remove(marker);
		}
	}

	/**
	 * mkdir(0700) 后校验（spec §4）：必须是目录、不是 symlink（含 junction），POSIX 上属主为当前
	 * 用户。已存在的目录若权限被放宽则收回 0700。任何一项不满足即 fail-closed：被抢占的目录
	 * 永远不会被授予。
	 */
	function ensureDir(path: string): void {
		try {
			mkdirSync(path, { mode: 0o700 });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new SessionTempError(path, describe(error));
		}
		let info: Stats;
		try {
			info = lstatSync(path);
		} catch (error) {
			throw new SessionTempError(path, describe(error));
		}
		if (info.isSymbolicLink() || !info.isDirectory()) throw new SessionTempError(path, "exists but is not a directory");
		const uid = process.getuid?.();
		if (uid === undefined) return;
		if (info.uid !== uid) throw new SessionTempError(path, `owned by uid ${info.uid}, expected ${uid}`);
		if ((info.mode & 0o777) !== 0o700) {
			try {
				chmodSync(path, 0o700);
			} catch (error) {
				throw new SessionTempError(path, describe(error));
			}
		}
	}

	return {
		path: (sessionId) => rootOf(sessionTempKey(sessionId)),
		ensure(sessionId) {
			if (!swept) {
				swept = true;
				sweep();
			}
			ensureDir(baseDir);
			const key = sessionTempKey(sessionId);
			const marker = markerOf(key);
			// 先标记后建目录：清扫方因此见不到「有目录无标记」的中间态。标记建好而目录创建失败时，
			// 标记随本进程退出后的下一次清扫一起消失。
			try {
				writeFileSync(marker, String(process.pid), { mode: 0o600 });
			} catch (error) {
				throw new SessionTempError(rootOf(key), describe(error));
			}
			ensureDir(rootOf(key));
			created.add(key);
			return rootOf(key);
		},
		dispose() {
			for (const key of created) {
				remove(markerOf(key));
				remove(rootOf(key));
			}
			created.clear();
		},
	};
}
