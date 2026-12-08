/**
 * Shared host adapter: the single source of operating-system facts. Generic code reads the fields
 * here and never compares platform names; `process.platform` and `process.arch` are read only in this
 * file. Tests that need another platform inject `hostFor(platform)`.
 *
 * Erasable TypeScript syntax only (no `enum`, `namespace`, or parameter properties): this file is
 * loaded through jiti and may also be loaded natively by `node:worker_threads`.
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

/**
 * Path semantics: the `node:path` implementation and case rule selected for the target platform.
 * The package's comparison key and "same or under" test have their only implementation here.
 */
export interface PathSemantics {
	readonly impl: typeof posix;
	readonly caseSensitive: boolean;
	/** Comparison key: normalized, trailing separators stripped, lowercased on case-insensitive platforms. */
	key(path: string): string;
	/** child is root itself or lies under root (on separator boundaries). */
	isSameOrUnder(child: string, root: string): boolean;
}

/** Bare drive letter (`c:`): the drive root after trailing-separator stripping, or the per-drive current directory; as a root, a child path has to continue with a separator. */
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
		// A drive-relative path (`C:work`, bare `C:`) resolves through the per-drive CWD, so it moves
		// with the process and is not inside the drive root; a drive root spelled with a separator
		// (`C:\\`) is inside itself.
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

/** Context a directory convention resolves against: environment and user home. */
export interface DirContext {
	env: NodeJS.ProcessEnv;
	home: string;
}

/**
 * Per-platform cache, data and user directory conventions. Location variables (XDG_*,
 * LOCALAPPDATA, APPDATA) accept absolute paths only: empty, missing and relative values all count
 * as unset. A convention that exists in one platform family only returns undefined on the other
 * side, so callers chain the other side's location with `??`.
 */
export interface DirConventions {
	/** XDG_CACHE_HOME first; when unset darwin uses ~/Library/Caches and the rest of POSIX ~/.cache. No such convention on win32. */
	libraryCache(context: DirContext, ...tail: string[]): string | undefined;
	/** System cache directory; darwin never reads XDG and is always ~/Library/Caches, the rest of POSIX uses XDG_CACHE_HOME or ~/.cache. No such convention on win32. */
	systemCache(context: DirContext, ...tail: string[]): string | undefined;
	/** Always ~/.cache, XDG ignored. No such convention on win32. */
	homeDotCache(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_CACHE_HOME; when unset ~/.cache. No such convention on win32. */
	dotCache(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_DATA_HOME; when unset the user data directory. No such convention on win32. */
	data(context: DirContext, ...tail: string[]): string | undefined;
	/** XDG_STATE_HOME; when unset ~/.local/state. No such convention on win32. */
	state(context: DirContext, ...tail: string[]): string | undefined;
	/** User data directory, XDG ignored: darwin ~/Library, linux ~/.local/share, win32 LOCALAPPDATA. */
	userLibrary(context: DirContext, ...tail: string[]): string;
	/** LOCALAPPDATA; when unset ~/AppData/Local. No such convention on POSIX. */
	localAppData(context: DirContext, ...tail: string[]): string | undefined;
	/** APPDATA; when unset ~/AppData/Roaming. No such convention on POSIX. */
	roamingAppData(context: DirContext, ...tail: string[]): string | undefined;
	/** Delimiter of list variables such as PATH and GOPATH. */
	readonly listDelimiter: string;
	/** XDG_RUNTIME_DIR value (admission checks are the caller's job); no such convention on win32. */
	runtimeRoot(env: NodeJS.ProcessEnv): string | undefined;
}

type EnvLookup = (env: NodeJS.ProcessEnv, name: string) => string | undefined;

const none = (): undefined => undefined;

/** Read a location variable that has to be absolute; empty, missing and relative values count as unset. */
function absoluteEnv(lookup: EnvLookup, env: NodeJS.ProcessEnv, name: string, impl: typeof posix): string | undefined {
	const value = lookup(env, name);
	return value !== undefined && value.length > 0 && impl.isAbsolute(value) ? impl.normalize(value) : undefined;
}

function createPosixDirs(platform: NodeJS.Platform, lookup: EnvLookup): DirConventions {
	const xdg = (env: NodeJS.ProcessEnv, name: string): string | undefined => absoluteEnv(lookup, env, name, posix);
	// macOS keeps its system cache in ~/Library/Caches; linux and the rest of POSIX use ~/.cache.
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

/** Host adapter: the single source of operating-system facts. */
export interface Host {
	readonly platform: NodeJS.Platform;
	/** Architecture of the running process; adapters are per platform, not per architecture. */
	readonly arch: string;
	readonly paths: PathSemantics;
	/** Read one environment variable; case-insensitive platforms match exactly first, then fold to lower case. */
	readonly envValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
	/** Per-platform cache, data and user directory conventions. */
	readonly dirs: DirConventions;
	/** User id of the process; Windows has no multi-user uid semantics and always reports null. */
	readonly uid: number | null;
	/** Whether the platform has a per-user uid namespace (POSIX yes, Windows no). */
	readonly hasUids: boolean;
	/** Root of a package's temp files: POSIX separates by uid, Windows %TEMP% is already per user. */
	userTempDir(name: string): string;
	/** Whether a path is an executable file: POSIX checks the execute bit, Windows only regular files (the extension decides). */
	isExecutable(path: string): boolean;
	/** Whether spawn creates its own process group (killTree then reaches grandchildren too). */
	readonly spawnDetached: boolean;
	/** Force-kill a process tree and report whether the kill command succeeded; no fallback. */
	readonly treeKill: (pid: number, signal: NodeJS.Signals) => boolean;
	/** Kill a child and every descendant; falls back to child.kill(signal) when treeKill fails or there is no pid. Must be called through the host object: the implementation reads treeKill through `this`. */
	killTree(child: ChildProcess, signal: NodeJS.Signals): void;
	/** Executable file name; callers pass the extension-less base name. */
	executableName(name: string): string;
	/** Spellings a command name may take inside one `PATH` directory, in probe order. Must be called through the host object: the Windows implementation reads envValue and paths through `this`. */
	commandSpellings(command: string, env: NodeJS.ProcessEnv): readonly string[];
	/** Whether the lookup still probes the cwd when `PATH` is unset. */
	readonly searchesCwdWhenPathIsUnset: boolean;
	/** Every `PATH` candidate for a command name, in probe order. Must be called through the host object: the implementation reads paths, envValue, commandSpellings, dirs and searchesCwdWhenPathIsUnset through `this`. */
	pathCandidates(command: string, options: { env: NodeJS.ProcessEnv; cwd: string }): string[];
	/** Resolve a command name to a launchable file; undefined when nothing executable matches. Must be called through the host object: the implementation reads pathCandidates, paths and isExecutable through `this`. */
	resolveCommand(name: string, options?: ResolveCommandOptions): string | undefined;
	/** How to spawn a resolved file: Windows command shims go through `cmd.exe`, the rest verbatim. Must be called through the host object: the Windows implementation reads envValue (ComSpec) through `this`. */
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

/** POSIX: a negative pid signals the whole process group (a detached spawn makes the child its leader). */
function posixTreeKill(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

/** Windows: `taskkill /T /F` terminates the whole tree synchronously and ignores the signal. */
function windowsTreeKill(pid: number, _signal: NodeJS.Signals): boolean {
	const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
	return result.error === undefined && result.status === 0;
}

/** Kill a child and every descendant: reads treeKill through `this`, falls back to child.kill(signal) without a pid or on failure. */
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
		// /tmp is shared between users: a fixed name would be taken over by the first user or squatted,
		// so the lookup separates by uid.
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
		// %TEMP% is already per user, so no uid suffix.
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

/** Host adapter for a platform; the same platform returns the same object. Every non-win32 platform uses POSIX semantics. */
export function hostFor(platform: NodeJS.Platform): Host {
	let host = hosts.get(platform);
	if (host === undefined) {
		host = platform === "win32" ? createWindowsHost() : createPosixHost(platform);
		hosts.set(platform, host);
	}
	return host;
}

/** Host adapter of the running process; cached at module level and re-evaluated when `/reload` re-imports. */
export function detectHost(): Host {
	return hostFor(process.platform);
}

/** Force-kill a process tree; reports whether the kill command succeeded. Without a pid or on failure it is false, and the caller falls back. */
export function terminateTree(child: ChildProcess, signal: NodeJS.Signals, host: Host = detectHost()): boolean {
	return child.pid !== undefined && host.treeKill(child.pid, signal);
}
