import type { ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

/**
 * 宿主适配器：操作系统事实的唯一来源。通用层只读取这里的字段，不比较平台名；
 * `process.platform` 只在 `detectHost()` 里被读取。需要覆盖另一平台的测试注入 `hostFor(platform)`。
 */

export type Shell = "bash" | "powershell";

/**
 * 路径语义：按目标平台选定的 `node:path` 实现与大小写规则。
 * 全包的「比较键」与「同根或在其下」判定只有这一处实现。
 */
export interface PathSemantics {
	readonly impl: typeof posix;
	readonly caseSensitive: boolean;
	/** 比较键：规范化、去尾部分隔符，大小写不敏感的平台再转小写。 */
	key(path: string): string;
	/** child 与 root 相同，或位于 root 之下（分隔符边界）。 */
	isSameOrUnder(child: string, root: string): boolean;
}

/** 裸盘符（`c:`）：去尾后的盘根，或每驱动器当前目录；作为根时子路径必须由分隔符继续。 */
const BARE_DRIVE = /^[a-z]:$/u;

function createPaths(impl: typeof posix, caseSensitive: boolean, trailingSeparators: RegExp): PathSemantics {
	const key = (path: string): string => {
		const normalized = impl.normalize(path).replace(trailingSeparators, "");
		return caseSensitive ? normalized : normalized.toLowerCase();
	};
	const isSameOrUnder = (child: string, root: string): boolean => {
		const c = key(child);
		const r = key(root);
		const sep = impl.sep;
		// 盘符相对路径（`C:work`）按 per-drive CWD 解析，结果随进程漂移，不算落在盘根之内。
		// 盘符相对路径（`C:work`、裸盘符 `C:`）按 per-drive CWD 解析，结果随进程漂移，不算落在盘根之内；
		// 带分隔符拼写的盘根（`C:\\`）与其自身相同。
		if (!caseSensitive && BARE_DRIVE.test(r)) {
			return c.startsWith(`${r}${sep}`) || (c === r && trailingSeparators.test(child));
		}
		if (c === r) return true;
		return c.startsWith(r === "" ? sep : r.endsWith(sep) ? r : `${r}${sep}`);
	};
	return { impl, caseSensitive, key, isSameOrUnder };
}

export const posixPaths: PathSemantics = createPaths(posix, true, /\/+$/u);
export const win32Paths: PathSemantics = createPaths(win32, false, /[\\/]+$/u);

/** 目录约定解析所需的上下文：环境变量与用户主目录。 */
export interface DirContext {
	env: NodeJS.ProcessEnv;
	home: string;
}

/**
 * 缓存、数据与用户目录的平台约定。位置类环境变量（XDG_*、LOCALAPPDATA、APPDATA）只接受绝对路径：
 * 空串、缺失与相对取值都按未设置处理。只在某一个平台家族存在的约定在另一侧返回 undefined，
 * 调用方用 `??` 接上另一侧的位置。
 */
export interface DirConventions {
	/** XDG_CACHE_HOME 优先；未设置时 darwin 为 ~/Library/Caches，其余 POSIX 为 ~/.cache。win32 无此约定。 */
	libraryCache(context: DirContext, ...tail: string[]): string | undefined;
	/** 系统缓存目录，darwin 上不读 XDG：darwin 恒为 ~/Library/Caches，其余 POSIX 为 XDG_CACHE_HOME 或 ~/.cache。win32 无此约定。 */
	systemCache(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_CACHE_HOME；未设置时为 ~/.cache。win32 无此约定。 */
	/** 恒为 ~/.cache，不读 XDG。win32 无此约定。 */
	homeDotCache(context: DirContext, ...tail: string[]): string | undefined;
	dotCache(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_DATA_HOME；未设置时为用户数据目录。win32 无此约定。 */
	data(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_STATE_HOME；未设置时为 ~/.local/state。win32 无此约定。 */
	state(context: DirContext, ...tail: string[]): string | undefined;
	/** 用户数据目录，不读 XDG：darwin 为 ~/Library，linux 为 ~/.local/share，win32 为 LOCALAPPDATA。 */
	userLibrary(context: DirContext, ...tail: string[]): string;
	/** LOCALAPPDATA；未设置时为 ~/AppData/Local。POSIX 无此约定。 */
	localAppData(context: DirContext, ...tail: string[]): string | undefined;
	/** APPDATA；未设置时为 ~/AppData/Roaming。POSIX 无此约定。 */
	roamingAppData(context: DirContext, ...tail: string[]): string | undefined;
	/** PATH、GOPATH 一类列表的分隔符。 */
	readonly listDelimiter: string;
	/** XDG_RUNTIME_DIR 的取值（准入检查由调用方负责）；win32 无此约定。 */
	runtimeRoot(env: NodeJS.ProcessEnv): string | undefined;
}

type EnvLookup = (env: NodeJS.ProcessEnv, name: string) => string | undefined;

const none = (): undefined => undefined;

/** 读一个「必须是绝对路径」的位置变量；空串、缺失与相对路径都按未设置处理。 */
function absoluteEnv(lookup: EnvLookup, env: NodeJS.ProcessEnv, name: string, impl: typeof posix): string | undefined {
	const value = lookup(env, name);
	return value !== undefined && value.length > 0 && impl.isAbsolute(value) ? impl.normalize(value) : undefined;
}

function createPosixDirs(platform: NodeJS.Platform, lookup: EnvLookup): DirConventions {
	const xdg = (env: NodeJS.ProcessEnv, name: string): string | undefined => absoluteEnv(lookup, env, name, posix);
	// macOS 的系统缓存目录是 ~/Library/Caches；linux 与其余 POSIX 沿用 ~/.cache。
	const systemCache =
		platform === "darwin"
			? (home: string) => posix.join(home, "Library", "Caches")
			: (home: string) => posix.join(home, ".cache");
	const library =
		platform === "darwin"
			? (home: string) => posix.join(home, "Library")
			: (home: string) => posix.join(home, ".local", "share");
	return {
		libraryCache: (context, ...tail) =>
			posix.join(xdg(context.env, "XDG_CACHE_HOME") ?? systemCache(context.home), ...tail),
		systemCache:
			platform === "darwin"
				? (context, ...tail) => posix.join(systemCache(context.home), ...tail)
				: (context, ...tail) =>
						posix.join(xdg(context.env, "XDG_CACHE_HOME") ?? posix.join(context.home, ".cache"), ...tail),
		homeDotCache: (context, ...tail) => posix.join(context.home, ".cache", ...tail),
		dotCache: (context, ...tail) =>
			posix.join(xdg(context.env, "XDG_CACHE_HOME") ?? posix.join(context.home, ".cache"), ...tail),
		data: (context, ...tail) =>
			posix.join(xdg(context.env, "XDG_DATA_HOME") ?? posix.join(context.home, ".local", "share"), ...tail),
		state: (context, ...tail) =>
			posix.join(xdg(context.env, "XDG_STATE_HOME") ?? posix.join(context.home, ".local", "state"), ...tail),
		userLibrary: (context, ...tail) => posix.join(library(context.home), ...tail),
		localAppData: none,
		roamingAppData: none,
		listDelimiter: ":",
		runtimeRoot: (env) => {
			const value = lookup(env, "XDG_RUNTIME_DIR");
			return value === undefined || value.length === 0 ? undefined : value;
		},
	};
}

function createWindowsDirs(lookup: EnvLookup): DirConventions {
	const override = (context: DirContext, name: string): string | undefined =>
		absoluteEnv(lookup, context.env, name, win32);
	const localAppData = (context: DirContext, ...tail: string[]): string =>
		win32.join(override(context, "LOCALAPPDATA") ?? win32.join(context.home, "AppData", "Local"), ...tail);
	return {
		libraryCache: none,
		systemCache: none,
		homeDotCache: none,
		dotCache: none,
		data: none,
		state: none,
		userLibrary: localAppData,
		localAppData,
		roamingAppData: (context, ...tail) =>
			win32.join(override(context, "APPDATA") ?? win32.join(context.home, "AppData", "Roaming"), ...tail),
		listDelimiter: ";",
		runtimeRoot: none,
	};
}

/** 受限 shell 之外的工具在受限模式下被拒绝（POSIX 宿主不会产生本错误）。 */
export class UnsupportedShellError extends Error {
	constructor(shell: string, confinable: readonly Shell[]) {
		super(
			`[sandbox: ${shell} is not supported in confined modes]\n` +
				`pi-sandbox confines commands through the ${confinable.join(" ")} tool(s) only — the command was NOT executed.\n` +
				`"danger-full-access" remains the only explicit bypass.`,
		);
		this.name = "UnsupportedShellError";
	}
}

/** Windows 受限模式只支持 pwsh（Ruling 2）：bash 在任何受限模式下拒绝执行，绝不 spawn。 */
export class UnsupportedWindowsShellError extends Error {
	constructor(shell: string) {
		super(
			`[sandbox: ${shell} is not supported on Windows]\n` +
				`pi-sandbox confines Windows commands through the powershell tool only; use the powershell tool instead of bash — the command was NOT executed.\n` +
				`bash stays fail-closed on Windows: enabling it explicitly does not unconfine it.\n` +
				`"danger-full-access" remains the only explicit bypass.`,
		);
		this.name = "UnsupportedWindowsShellError";
	}
}

export interface Host {
	readonly platform: NodeJS.Platform;
	readonly paths: PathSemantics;
	/** 读一个环境变量；变量名大小写不敏感的平台先精确匹配，再按小写回退。 */
	readonly envValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
	/** 受限模式下可以执行的 shell 工具名。 */
	readonly confinableShells: readonly Shell[];
	/** 受限模式下必须拒绝执行的 shell 工具名。 */
	readonly refusedShells: readonly Shell[];
	/** 是否注册 pwsh 工具覆盖。 */
	readonly registerPowerShellTool: boolean;
	/** shell 在 refusedShells 之内时抛给模型的错误。 */
	unsupportedShellError(shell: string): Error;
	/** spawn 是否建立独立进程组（killTree 才能连带孙进程一起杀）。 */
	readonly spawnDetached: boolean;
	/** 杀掉子进程及其全部子孙。 */
	killTree(child: ChildProcess, signal: NodeJS.Signals): void;
	/** 会话 temp 根的基目录。 */
	tempBaseDir(): string;
	/** 路径是否是一个可执行文件：POSIX 看执行位，Windows 只看是否为普通文件（由扩展名决定）。 */
	isExecutable(path: string): boolean;
	/** 缓存、数据与用户目录的平台约定。 */
	readonly dirs: DirConventions;
	/** 进程的用户 id；Windows 没有多用户 uid 语义，恒为 null。 */
	readonly uid: number | null;
	/** 平台是否有 per-user 的 uid 命名空间（POSIX 有，Windows 没有）。 */
	readonly hasUids: boolean;
}

const POSIX_CONFINABLE_SHELLS: readonly Shell[] = ["bash", "powershell"];

/** 杀整个进程组（detached spawn → 子进程是组长）；失败（无 pid / 组不存在）回退杀直接子进程。 */
function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {}
	}
	child.kill(signal);
}

function posixIsExecutable(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function posixTempBaseDir(): string {
	// /tmp 多用户共享：固定名会被首个用户独占或被抢占，所以按 uid 区分。
	const user = process.getuid?.() ?? "user";
	return join(tmpdir(), `pi-sandbox-${user}`);
}

function posixUnsupportedShellError(shell: string): Error {
	return new UnsupportedShellError(shell, POSIX_CONFINABLE_SHELLS);
}

function createPosixHost(platform: NodeJS.Platform): Host {
	return {
		platform,
		paths: posixPaths,
		envValue: (env, name) => env[name],
		dirs: createPosixDirs(platform, (env, name) => env[name]),
		uid: process.getuid?.() ?? null,
		hasUids: true,
		confinableShells: POSIX_CONFINABLE_SHELLS,
		refusedShells: [],
		registerPowerShellTool: false,
		unsupportedShellError: posixUnsupportedShellError,
		spawnDetached: true,
		killTree: killProcessGroup,
		tempBaseDir: posixTempBaseDir,
		isExecutable: posixIsExecutable,
	};
}

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const exact = env[name];
	if (exact !== undefined) return exact;
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : env[key];
}

function createWindowsHost(): Host {
	return {
		platform: "win32",
		paths: win32Paths,
		envValue: windowsEnvValue,
		dirs: createWindowsDirs(windowsEnvValue),
		uid: null,
		hasUids: false,
		confinableShells: ["powershell"],
		refusedShells: ["bash"],
		registerPowerShellTool: true,
		unsupportedShellError: (shell) => new UnsupportedWindowsShellError(shell),
		spawnDetached: false,
		// win32 没有进程组：杀 runner 即关闭 Job，受限子孙随之灭亡（spec §4.7）
		killTree: (child, signal) => {
			child.kill(signal);
		},
		// %TEMP% 已是每用户目录，不再按 uid 区分。
		tempBaseDir: () => join(tmpdir(), "pi-sandbox"),
		isExecutable: isRegularFile,
	};
}

const hosts = new Map<NodeJS.Platform, Host>();

/** 某个平台的宿主适配器；同一平台返回同一对象。非 win32 平台一律按 POSIX 语义。 */
export function hostFor(platform: NodeJS.Platform): Host {
	let host = hosts.get(platform);
	if (host === undefined) {
		host = platform === "win32" ? createWindowsHost() : createPosixHost(platform);
		hosts.set(platform, host);
	}
	return host;
}

/** 运行中进程的宿主适配器；结果缓存在模块级，`/reload` 重新 import 后重新求值。 */
export function detectHost(): Host {
	return hostFor(process.platform);
}
