/**
 * 共享宿主适配器：操作系统事实的唯一来源。通用层只读取这里的字段，不比较平台名；
 * `process.platform` 与 `process.arch` 只在本文件读取。需要覆盖另一平台的测试注入 `hostFor(platform)`。
 *
 * 只使用可擦除的 TypeScript 语法（不用 `enum`、`namespace`、参数属性）：本文件既经 jiti 加载，
 * 也可能被 `node:worker_threads` 以 Node 原生方式加载。
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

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

/** Everything a spawn needs once the host has decided how to run a command. */
export interface CommandLaunch {
	readonly file: string;
	readonly args: readonly string[];
	readonly options: SpawnOptions;
}

/** Inputs to {@link Host.resolveCommand}; every missing field defaults to the current process. */
export interface ResolveCommandOptions {
	/** Environment to read `PATH` / `PATHEXT` from. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Base for empty and relative `PATH` entries. Default: `process.cwd()`. */
	cwd?: string;
	/** Overrides the host's own executability test. */
	isExecutable?: (path: string) => boolean;
}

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

/** 宿主适配器：操作系统事实的唯一来源。 */
export interface Host {
	readonly platform: NodeJS.Platform;
	/** 运行进程的架构；适配器按平台区分，不按架构区分。 */
	readonly arch: string;
	readonly paths: PathSemantics;
	/** 读一个环境变量；变量名大小写不敏感的平台先精确匹配，再按小写回退。 */
	readonly envValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
	/** 缓存、数据与用户目录的平台约定。 */
	readonly dirs: DirConventions;
	/** 进程的用户 id；Windows 没有多用户 uid 语义，恒为 null。 */
	readonly uid: number | null;
	/** 平台是否有 per-user 的 uid 命名空间（POSIX 有，Windows 没有）。 */
	readonly hasUids: boolean;
	/** 包级临时目录的根：POSIX 按 uid 区分，Windows 的 %TEMP% 已按用户隔离。 */
	userTempDir(name: string): string;
	/** 路径是否是一个可执行文件：POSIX 看执行位，Windows 只看是否为普通文件（由扩展名决定）。 */
	isExecutable(path: string): boolean;
	/** spawn 是否建立独立进程组（killTree 才能连带孙进程一起杀）。 */
	readonly spawnDetached: boolean;
	/** 对一棵进程树执行强杀，返回强杀命令是否成功；不回退 */
	readonly treeKill: (pid: number, signal: NodeJS.Signals) => boolean;
	/** 杀掉子进程及其全部子孙；treeKill 失败或没有 pid 时回退 child.kill(signal)。必须经宿主对象调用：实现经 `this` 读取 treeKill。 */
	killTree(child: ChildProcess, signal: NodeJS.Signals): void;
	/** 可执行文件名；调用方传不带扩展名的基本名。 */
	executableName(name: string): string;
	/** Spellings a command name may take inside one `PATH` directory, in probe order. */
	commandSpellings(command: string, env: NodeJS.ProcessEnv): readonly string[];
	/** Whether the lookup still probes the cwd when `PATH` is unset. */
	readonly searchesCwdWhenPathIsUnset: boolean;
	/** Every `PATH` candidate for a command name, in probe order. */
	pathCandidates(command: string, options: { env: NodeJS.ProcessEnv; cwd: string }): string[];
	/** Resolve a command name to a launchable file; undefined when nothing executable matches. */
	resolveCommand(name: string, options?: ResolveCommandOptions): string | undefined;
	/** How to spawn a resolved file: Windows command shims go through `cmd.exe`, the rest verbatim. */
	launch(file: string, args: readonly string[]): CommandLaunch;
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

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const exact = env[name];
	if (exact !== undefined) return exact;
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : env[key];
}

/** POSIX：负 pid 杀整个进程组（detached spawn → 子进程是组长）。 */
function posixTreeKill(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

/** Windows：`taskkill /T /F` 同步终止整棵树，不看信号。 */
function windowsTreeKill(pid: number, _signal: NodeJS.Signals): boolean {
	const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
	return result.error === undefined && result.status === 0;
}

/** 杀掉子进程及其全部子孙：经 `this` 读取 treeKill，失败或没有 pid 时回退 child.kill(signal)。 */
function killTreeWith(this: Host, child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined || !this.treeKill(child.pid, signal)) child.kill(signal);
}

/** Windows default applied when `PATHEXT` is missing or empty. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** A Windows command shim: Node 20+ refuses to spawn it without a shell. */
const WINDOWS_SCRIPT = /\.(cmd|bat)$/iu;

/**
 * Spellings a Windows lookup may produce inside one `PATH` directory, in probe order.
 *
 * The bare command comes first (extensionless binaries) and each `PATHEXT` spelling follows.
 * A command that already carries an extension is used verbatim: `node.exe` is never
 * `node.exe.COM`.
 */
function windowsSpellings(command: string, pathext: string | undefined, impl: typeof posix): readonly string[] {
	const names = [command];
	if (impl.extname(command) !== "") return names;
	const seen = new Set<string>([command.toLowerCase()]);
	const extensions = pathext === undefined || pathext.length === 0 ? DEFAULT_PATHEXT : pathext;
	for (const extension of extensions.split(";")) {
		if (extension.length === 0) continue;
		const name = `${command}${extension}`;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		names.push(name);
	}
	return names;
}

/** Windows spellings read `PATHEXT` case-insensitively through the host's own environment lookup. */
function windowsCommandSpellings(this: Host, command: string, env: NodeJS.ProcessEnv): readonly string[] {
	return windowsSpellings(command, this.envValue(env, "PATHEXT"), this.paths.impl);
}

/**
 * Every path a `PATH` lookup probes for `command`, in probe order.
 *
 * Pure: no filesystem access and no caching, so the caller keeps its accept policy. An empty
 * entry means the cwd itself and a relative entry resolves against `cwd`. An explicitly empty
 * `PATH` is one empty entry; a missing one produces no candidates unless the platform still
 * searches the cwd. Candidates are deduplicated by the platform's comparison key.
 */
function pathCandidatesWith(
	this: Host,
	command: string,
	{ env, cwd }: { env: NodeJS.ProcessEnv; cwd: string },
): string[] {
	if (command.length === 0) return [];
	const path = this.paths.impl;
	const pathValue = this.envValue(env, "PATH");
	if (pathValue === undefined && !this.searchesCwdWhenPathIsUnset) return [];

	const names = this.commandSpellings(command, env);
	const entries = (pathValue ?? "").split(this.dirs.listDelimiter);
	const seen = new Set<string>();
	const candidates: string[] = [];
	for (const entry of entries) {
		const directory = path.resolve(cwd, entry.length === 0 ? "." : entry);
		for (const name of names) {
			const candidate = path.join(directory, name);
			const key = this.paths.key(candidate);
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push(candidate);
		}
	}
	return candidates;
}

/**
 * Resolve a command name to a launchable file.
 *
 * A name that carries a path separator is a path: only that file is tested. Otherwise the `PATH`
 * candidates are probed in order and the first executable one wins. With `preferExtension` the
 * extensioned candidates go first: npm puts POSIX shell scripts under the bare name, which Windows
 * cannot execute.
 */
function resolveCommandFrom(
	host: Host,
	name: string,
	preferExtension: boolean,
	options: ResolveCommandOptions = {},
): string | undefined {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const isExecutable = options.isExecutable ?? ((path: string) => host.isExecutable(path));
	if (name.includes("/") || name.includes("\\")) return isExecutable(name) ? name : undefined;

	const candidates = host.pathCandidates(name, { env, cwd });
	if (preferExtension) {
		const extensioned = candidates.find(
			(candidate) => host.paths.impl.extname(candidate) !== "" && isExecutable(candidate),
		);
		if (extensioned !== undefined) return extensioned;
	}
	return candidates.find((candidate) => isExecutable(candidate));
}

function posixResolveCommand(this: Host, name: string, options?: ResolveCommandOptions): string | undefined {
	return resolveCommandFrom(this, name, false, options);
}

function windowsResolveCommand(this: Host, name: string, options?: ResolveCommandOptions): string | undefined {
	return resolveCommandFrom(this, name, true, options);
}

/**
 * Quote one argument for a cmd.exe command line.
 *
 * Internal quotes are doubled so that cmd.exe's quote state stays balanced; backslashes before a
 * quote and before the closing quote are doubled so that the child does not read the delimiting
 * quote as an escaped literal (Windows CRT rules).
 */
export function quoteWindowsShellArg(argument: unknown): string {
	let quoted = '"';
	let backslashes = 0;
	for (const char of String(argument)) {
		if (char === "\\") {
			backslashes += 1;
			continue;
		}
		if (char === '"') {
			quoted += `${"\\".repeat(backslashes * 2)}""`;
		} else {
			quoted += "\\".repeat(backslashes) + char;
		}
		backslashes = 0;
	}
	return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

/** Build the full command line Windows `shell: true` needs; Node no longer escapes the arguments. */
export function buildWindowsCommandLine(command: string, args: readonly string[]): string {
	return [command, ...args].map((argument) => quoteWindowsShellArg(argument)).join(" ");
}

/** Windows runs `.cmd` / `.bat` shims through `ComSpec`, quoting the whole command line once more. */
function windowsLaunch(this: Host, file: string, args: readonly string[]): CommandLaunch {
	if (!WINDOWS_SCRIPT.test(file)) return { file, args, options: {} };
	return {
		file: this.envValue(process.env, "ComSpec") ?? "cmd.exe",
		args: ["/d", "/s", "/c", `"${buildWindowsCommandLine(file, args)}"`],
		options: { windowsVerbatimArguments: true },
	};
}

function createPosixHost(platform: NodeJS.Platform): Host {
	const uid = process.getuid?.() ?? null;
	return {
		platform,
		arch: process.arch,
		paths: posixPaths,
		envValue: (env, name) => env[name],
		dirs: createPosixDirs(platform, (env, name) => env[name]),
		uid,
		hasUids: true,
		// /tmp 多用户共享：固定名会被首个用户独占或被抢占，所以按 uid 区分。
		userTempDir: (name) => join(tmpdir(), `${name}-${uid ?? 0}`),
		isExecutable: posixIsExecutable,
		spawnDetached: true,
		treeKill: posixTreeKill,
		killTree: killTreeWith,
		executableName: (name) => name,
		commandSpellings: (command) => [command],
		searchesCwdWhenPathIsUnset: false,
		pathCandidates: pathCandidatesWith,
		resolveCommand: posixResolveCommand,
		launch: (file, args) => ({ file, args, options: {} }),
	};
}

function createWindowsHost(): Host {
	return {
		platform: "win32",
		arch: process.arch,
		paths: win32Paths,
		envValue: windowsEnvValue,
		dirs: createWindowsDirs(windowsEnvValue),
		uid: null,
		hasUids: false,
		// %TEMP% 已是每用户目录，不再按 uid 区分。
		userTempDir: (name) => join(tmpdir(), name),
		isExecutable: isRegularFile,
		spawnDetached: false,
		treeKill: windowsTreeKill,
		killTree: killTreeWith,
		executableName: (name) => `${name}.exe`,
		commandSpellings: windowsCommandSpellings,
		searchesCwdWhenPathIsUnset: true,
		pathCandidates: pathCandidatesWith,
		resolveCommand: windowsResolveCommand,
		launch: windowsLaunch,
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

/** 强杀一棵进程树；返回强杀命令是否成功。没有 pid 或命令失败时为 false，由调用方回退。 */
export function terminateTree(child: ChildProcess, signal: NodeJS.Signals, host: Host = detectHost()): boolean {
	return child.pid !== undefined && host.treeKill(child.pid, signal);
}
