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
		if (!caseSensitive && BARE_DRIVE.test(r)) return c.startsWith(`${r}${sep}`);
		if (c === r) return true;
		return c.startsWith(r === "" ? sep : r.endsWith(sep) ? r : `${r}${sep}`);
	};
	return { impl, caseSensitive, key, isSameOrUnder };
}

export const posixPaths: PathSemantics = createPaths(posix, true, /\/+$/u);
export const win32Paths: PathSemantics = createPaths(win32, false, /[\\/]+$/u);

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
