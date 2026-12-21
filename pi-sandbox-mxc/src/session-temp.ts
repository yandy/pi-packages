import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	type Dirent,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	type Stats,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
// 本模块会被 node:worker_threads 以 Node 原生类型剥离直接加载（tests/unit/session-temp.test.ts 的并发用例），
// 纯 Node 的 ESM 解析不做扩展名推断：相对导入必须带扩展名，与 src/win32/*.js 的约束相同。
import { detectHost, hostFor } from "./host.ts";

/**
 * 会话 temp 根（spec 2026-12-02）：每个会话一个的真实宿主目录，是 workspace-write 下唯一的 temp
 * 可写根，也是模型发起的命令进程的 TMPDIR / TMP / TEMP 取值。
 *
 * 本模块只负责目录本身——布局、安全创建、存活标记、清扫与 env 派生；授予由 runners / fence 完成
 * （都按真实路径授予，不做挂载映射），接线在 tools.ts，生命周期在 index.ts。
 *
 * 布局（spec §3）：
 *   <os.tmpdir()>/pi-sandbox-mxc-<uid>/<key>/   POSIX（/tmp 多用户共享，固定名会被首个用户独占或被抢占）
 *   <os.tmpdir()>/pi-sandbox-mxc/<key>/         win32（%TEMP% 已是每用户目录）
 *   <基目录>/.<key>.pid                     存活标记，位于会话目录**之外**——会话目录对受限命令可写，
 *                                            标记放在里面会被 `find $TMPDIR -delete` 一类命令删掉。
 */

/** 模型发起的命令进程里指向会话 temp 根的环境变量（spec §5）。 */
export const SESSION_TEMP_ENV_VARS = ["TMPDIR", "TMP", "TEMP"] as const;

/** 标记超过这个时长未刷新即清扫，即使 pid 仍存活——重启后 pid 会被其它进程复用（spec §6）。 */
export const SESSION_TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** pid 的 int32 上限：越界的数值不是任何系统上可能的 pid，一律按无效标记处理。 */
const PID_MAX = 0x7fff_ffff;

/** 标记写入的临时文件名 `.<key>.pid.<pid>.tmp`（rename 之前的中转文件）。 */
const STAGING_PATTERN = /^\.(\S+)\.pid\.(\d+)\.tmp$/u;

/** 会话 temp 目录无法准备：fail-closed，命令不执行。 */
export class SessionTempError extends Error {
	constructor(path: string, reason: string) {
		super(`sandbox: cannot prepare the session temp dir ${path}: ${reason} — the command was NOT executed.`);
		this.name = "SessionTempError";
	}
}

/**
 * 会话目录名：可读前缀将会话 id 中 `[^\w.-]` 折叠为 `_` 并截断到 100 字符，再附完整原始
 * session id 的 SHA-256，避免清洗或截断让不同会话共用目录；拿不到会话 id 时为 `process-<pid>`。
 * 结果永不以点开头：点开头的名字是标记（`.<key>.pid`）与清扫忽略项的命名空间。
 */
export function sessionTempKey(sessionId: string | null, pid: number = process.pid): string {
	if (sessionId === null) return `process-${pid}`;
	const readable = sessionId.replace(/[^\w.-]+/g, "_").slice(0, 100);
	const prefix = readable.replace(/^\.+/, (dots) => "_".repeat(dots.length)) || "session";
	const digest = createHash("sha256").update(sessionId, "utf16le").digest("hex");
	return `${prefix}-${digest}`;
}

/** 基目录：跟随 pi 进程的 os.tmpdir()（内存盘还是磁盘沿用宿主的 temp 策略）；布局约定来自宿主适配器。 */
export function sessionTempBaseDir(platform: NodeJS.Platform = detectHost().platform): string {
	return hostFor(platform).tempBaseDir();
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
	/** 测试注入：目录属主校验值；null 跳过 uid 校验，缺省取当前宿主 uid。 */
	_uid?: number | null;
}

export interface SessionTemp {
	/** 计划路径 `<基目录>/<key>`；纯函数，不触碰文件系统。 */
	path(sessionId: string | null): string;
	/**
	 * 返回会话 temp 根。本实例首次调用先清扫残余；然后校验基目录、写存活标记、创建并校验会话目录
	 * （spec §4）。每次调用重写标记以刷新其 mtime。任一校验失败抛 SessionTempError。
	 */
	ensure(sessionId: string | null): string;
	/** 删除本实例拥有的全部会话目录及其标记（尽力而为，失败静默，留给清扫）。 */
	dispose(): void;
	/** reload 时保留目录并发布本包所有权记录；此后本实例不能再删除这些目录。 */
	retain?(): void;
	/** 从同一基目录的前一个重载实例接管指定会话；路径与标记校验失败时不接管。 */
	adopt?(sessionId: string | null): void;
}

/**
 * `process.kill(pid, 0)`：ESRCH 表示进程不存在；ERR_OUT_OF_RANGE / EINVAL 表示这个数值不可能是
 * 活进程的 pid；EPERM 等其余错误表示进程存在但无权发信号，按存活处理。
 */
function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return !["ESRCH", "ERR_OUT_OF_RANGE", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");
	}
}

function describe(error: unknown): string {
	const code = (error as NodeJS.ErrnoException).code;
	return code ?? (error instanceof Error ? error.message : String(error));
}

/** 标记里的 pid：只有 1..PID_MAX 的整数才是可用的存活依据；缺失、空白、非数字、0、负数或越界一律视为无效。 */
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
	return Number.isSafeInteger(pid) && pid > 0 && pid <= PID_MAX ? pid : undefined;
}

interface SessionTempOwnershipRecord {
	readonly baseDir: string;
	readonly key: string;
	readonly sessionId: string | null;
	readonly owner: object;
}

type SessionTempOwnershipStore = Map<string, Map<string, SessionTempOwnershipRecord>>;

/** 仅限本包的 reload 所有权槽位；记录永不包含可删除路径，路径始终由当前实例重新计算。 */
const SESSION_TEMP_OWNERSHIP_KEY = Symbol.for("@yandy0725/pi-sandbox-mxc:session-temp-ownership");

function readOwnershipStore(): SessionTempOwnershipStore | undefined {
	const value = (globalThis as Record<symbol, unknown>)[SESSION_TEMP_OWNERSHIP_KEY];
	return value instanceof Map ? (value as SessionTempOwnershipStore) : undefined;
}

function ownershipAt(
	store: SessionTempOwnershipStore,
	baseDir: string,
	key: string,
): SessionTempOwnershipRecord | undefined {
	const record = store.get(baseDir)?.get(key);
	if (
		record === undefined ||
		record.baseDir !== baseDir ||
		record.key !== key ||
		(typeof record.sessionId !== "string" && record.sessionId !== null) ||
		typeof record.owner !== "object" ||
		record.owner === null
	) {
		return undefined;
	}
	return record;
}

function ownershipFor(
	store: SessionTempOwnershipStore,
	baseDir: string,
	key: string,
	sessionId: string | null,
): SessionTempOwnershipRecord | undefined {
	const record = ownershipAt(store, baseDir, key);
	return record?.sessionId === sessionId ? record : undefined;
}

/**
 * 每个扩展实例（每个会话）一个：`created` 只记本实例 ensure 或安全接管的键与原始会话身份。
 * reload 通过本包 globalThis 槽位移交所有权；stale owner 与全局记录里的路径都无权触发删除。
 */
export function createSessionTemp(deps: SessionTempDeps = {}): SessionTemp {
	const baseDir = deps._baseDir ?? sessionTempBaseDir();
	const isAlive = deps._isAlive ?? defaultIsAlive;
	const now = deps._now ?? Date.now;
	const uid = deps._uid === undefined ? detectHost().uid : deps._uid;
	const created = new Map<string, string | null>();
	const owner = {};
	let retired = false;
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
	 * 标记的发布与刷新必须原子（spec §6）：就地 truncate 重写会留下「已清空、尚未写入」的窗口，
	 * 并发的清扫方读到空内容即判失效，随即删掉活跃会话的目录。因此同一进程再次 ensure 时内容不变，
	 * 只刷新 mtime；内容变化（新进程接管同一会话目录）时写临时文件再 rename 覆盖。
	 * staging 写入或 rename 失败时不得退回就地写入；清理 staging 并 fail-closed，保留既有标记。
	 */
	function writeMarker(marker: string, root: string): void {
		if (readPid(marker) === process.pid) {
			try {
				const at = new Date();
				utimesSync(marker, at, at);
				return;
			} catch {
				// 标记在读取之后被移除：落到重写路径。
			}
		}
		const staging = `${marker}.${process.pid}.tmp`;
		try {
			writeFileSync(staging, String(process.pid), { mode: 0o600 });
			renameSync(staging, marker);
			return;
		} catch (error) {
			remove(staging);
			throw new SessionTempError(root, describe(error));
		}
	}

	/**
	 * 清扫（spec §6）只以标记为依据：会话目录的标记缺失或失效即删（先标记后目录）；没有目录的
	 * 标记同样按失效判定——存活且新鲜的标记属于另一个进程正在创建中的会话，不能动。
	 * 标记写入的中转文件按它内嵌的 pid 判定（进程已不在即删）。点开头的目录、既非目录也非标记的
	 * 条目不是本模块的布局，一律不碰；symlink 不跟随。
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
			if (!entry.isFile() || !entry.name.startsWith(".")) continue;
			const staging = STAGING_PATTERN.exec(entry.name);
			if (staging !== null) {
				const pid = Number(staging[2]);
				if (!Number.isSafeInteger(pid) || pid <= 0 || !isAlive(pid)) remove(join(baseDir, entry.name));
				continue;
			}
			if (!entry.name.endsWith(".pid")) continue;
			if (sessionDirNames.has(entry.name.slice(1, -".pid".length))) continue;
			const marker = join(baseDir, entry.name);
			if (isStale(marker)) remove(marker);
		}
	}

	/**
	 * mkdir(0700)，已存在则校验（spec §4）：必须是目录、不是 symlink（含 junction），POSIX 上属主为
	 * 当前用户。已存在的目录若权限被放宽则收回 0700。任何一项不满足即 fail-closed：被抢占的目录
	 * 永远不会被授予。
	 */
	function ensureDir(path: string): void {
		for (let attempt = 0; ; attempt++) {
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
				// EEXIST 之后又 ENOENT：目录刚被并发的清扫移除（它的标记曾被判失效）。重建一次。
				if (attempt === 0 && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw new SessionTempError(path, describe(error));
			}
			validateDir(path, info);
			return;
		}
	}

	/** 已存在目录的校验：目录、非 symlink、属主为当前用户；权限被放宽则收回 0700。 */
	function validateDir(path: string, info: Stats): void {
		if (info.isSymbolicLink() || !info.isDirectory()) throw new SessionTempError(path, "exists but is not a directory");
		if (uid === null) return;
		if (info.uid !== uid) throw new SessionTempError(path, `owned by uid ${info.uid}, expected ${uid}`);
		if ((info.mode & 0o777) !== 0o700) {
			try {
				chmodSync(path, 0o700);
			} catch (error) {
				throw new SessionTempError(path, describe(error));
			}
		}
	}

	function setOwnership(store: SessionTempOwnershipStore, key: string, sessionId: string | null): void {
		let sessions = store.get(baseDir);
		if (sessions === undefined) {
			sessions = new Map();
			store.set(baseDir, sessions);
		}
		sessions.set(key, { baseDir, key, sessionId, owner });
	}

	/** 首次工具调用也能接管 reload 遗留记录，即使 session_start 的会话 id 不可得。 */
	function claimRetained(key: string, sessionId: string | null): void {
		const store = readOwnershipStore();
		if (store !== undefined && ownershipFor(store, baseDir, key, sessionId) !== undefined) {
			setOwnership(store, key, sessionId);
		}
	}

	function adopt(sessionId: string | null): void {
		const store = readOwnershipStore();
		if (store === undefined) return;
		const key = sessionTempKey(sessionId);
		if (ownershipFor(store, baseDir, key, sessionId) === undefined) return;
		const root = rootOf(key);
		const marker = markerOf(key);
		try {
			// 全局记录只提供接管候选；基目录、会话目录和标记都必须重新通过现有安全校验。
			validateDir(baseDir, lstatSync(baseDir));
			validateDir(root, lstatSync(root));
			const markerInfo = lstatSync(marker);
			if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || isStale(marker)) return;
		} catch {
			return;
		}
		setOwnership(store, key, sessionId);
		created.set(key, sessionId);
	}

	function retain(): void {
		if (retired) return;
		retired = true;
		if (created.size === 0) return;
		const existing = readOwnershipStore();
		const store = existing ?? new Map<string, Map<string, SessionTempOwnershipRecord>>();
		if (existing === undefined) {
			(globalThis as Record<symbol, unknown>)[SESSION_TEMP_OWNERSHIP_KEY] = store;
		}
		for (const [key, sessionId] of created) {
			const record = ownershipAt(store, baseDir, key);
			// 迟到的 retain 不得抢回已由 replacement 取得的所有权，也不能改写原始会话身份。
			if (record === undefined || (record.owner === owner && record.sessionId === sessionId)) {
				setOwnership(store, key, sessionId);
			}
		}
	}

	function forgetOwnership(store: SessionTempOwnershipStore | undefined, key: string): void {
		if (store === undefined) return;
		const sessions = store.get(baseDir);
		sessions?.delete(key);
		if (sessions?.size === 0) store.delete(baseDir);
		if (store.size === 0 && readOwnershipStore() === store) {
			delete (globalThis as Record<symbol, unknown>)[SESSION_TEMP_OWNERSHIP_KEY];
		}
	}

	return {
		path: (sessionId) => rootOf(sessionTempKey(sessionId)),
		ensure(sessionId) {
			// 先校验基目录，再清扫：被抢占的基目录（symlink / 他人属主 / 非目录）必须在任何 readdir、rm
			// 之前 fail-closed，否则清扫会沿 symlink 进入攻击者选定的真实目录删东西。
			ensureDir(baseDir);
			if (!swept) {
				swept = true;
				sweep();
			}
			const key = sessionTempKey(sessionId);
			// 先标记后建目录：清扫方因此见不到「有目录无标记」的中间态。标记建好而目录创建失败时，
			// 标记随本进程退出后的下一次清扫一起消失。
			writeMarker(markerOf(key), rootOf(key));
			ensureDir(rootOf(key));
			claimRetained(key, sessionId);
			created.set(key, sessionId);
			return rootOf(key);
		},
		dispose() {
			if (retired) {
				created.clear();
				return;
			}
			const store = readOwnershipStore();
			for (const [key, sessionId] of created) {
				const record = store === undefined ? undefined : ownershipAt(store, baseDir, key);
				if (record !== undefined && (record.owner !== owner || record.sessionId !== sessionId)) continue;
				remove(markerOf(key));
				remove(rootOf(key));
				if (record !== undefined) forgetOwnership(store, key);
			}
			created.clear();
		},
		retain,
		adopt,
	};
}
