/**
 * 可追踪的子进程树生命周期：`pnpm pack`、`pi install`、`pi --mode rpc` 三步都必须保证
 * 「超时之后后代进程真的退出」才能继续删临时目录。
 *
 * 为什么 `spawnSync` + `timeout` 不够：它只终止直接子进程（Windows 上还可能只是那个 shell），
 * 而 `pnpm` 自己会派生 `pi`、`npm`、`node`。临时安装目录随后就被删掉，残留后代仍会往里写，
 * Windows 上甚至会因为文件被占用直接删不掉。
 *
 * 统一协议：
 * 1. POSIX 用 `detached: true` 建独立进程组（`pgid === pid`），Windows 用 `taskkill /T /F`；
 * 2. 先给宽限期等自行退出；超时或组内仍有成员存活时整组强杀；
 * 3. **强杀后必须等到进程组真的消失**（POSIX 轮询 `kill(-pgid, 0)` 到 ESRCH，含回收僵尸），
 *    函数返回后调用方才可以删除临时目录。
 *
 * Windows 说明：没有进程组，`taskkill /T /F` 同步杀完整棵树后才返回；这里只额外等待直接
 * 子进程退出，无法再轮询后代。`reapTree` 只有在 taskkill 成功且直接子进程确认退出时才返回
 * `true`，强杀失败或等待超时都必须由调用方报告。
 */

import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";

/** Windows 上 `pnpm` 是 `.cmd`/`.exe` 包装，Node 20+ 不允许无 shell 直接 spawn `.cmd`。 */
export const IS_WINDOWS = process.platform === "win32";

/** 默认宽限：等进程自行退出多久再强杀。 */
export const DEFAULT_EXIT_GRACE_MS = 15_000;

/** 强杀后等进程组消失的上限。 */
export const DEFAULT_KILL_GRACE_MS = 10_000;

/** 轮询进程组存活状态的间隔。 */
const GROUP_POLL_INTERVAL_MS = 25;

export type TrackedChildProcess = ChildProcess & {
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
};

export interface TrackedProcessErrorOptions {
	stdout?: string;
	stderr?: string;
	timedOut?: boolean;
}

/** 被追踪命令自身失败（spawn 失败 / 超时）时抛出，消息里带完整命令与输出。 */
export class TrackedProcessError extends Error {
	stdout: string;
	stderr: string;
	timedOut: boolean;

	constructor(message: string, { stdout = "", stderr = "", timedOut = false }: TrackedProcessErrorOptions = {}) {
		super(message);
		this.name = "TrackedProcessError";
		this.stdout = stdout;
		this.stderr = stderr;
		this.timedOut = timedOut;
	}
}

export interface ReapTreeOptions {
	exitGraceMs?: number;
	killGraceMs?: number;
}

export interface RunTrackedOptions extends SpawnOptions, ReapTreeOptions {
	timeoutMs?: number;
}

export interface TrackedResult {
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * 把一个参数编码为 cmd.exe 命令行中的单个参数。
 *
 * 内部引号翻倍，保证 cmd.exe 的引号状态保持配对；引号前与末尾的反斜杠也翻倍，
 * 避免子进程按 Windows CRT 规则把定界引号当成转义后的字面引号。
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

/** 构造 Windows shell:true 所需的完整命令行；Node 不再自行拼接未转义的 args。 */
export function buildWindowsCommandLine(command: string, args: string[]): string {
	return [command, ...args].map((argument) => quoteWindowsShellArg(argument)).join(" ");
}

/**
 * 启动一个可追踪的进程：POSIX 独立进程组，Windows 走 shell（`pnpm` 是 `.cmd`）。
 *
 * stdout/stderr 始终按字符串累积，调用方既可以用 `output()` 事后取全文，也可以自己再挂
 * `data` 监听做流式解析（RPC 步骤就是这样读 JSON 行的）。
 */
export function spawnTracked(
	command: string,
	args: string[],
	options: SpawnOptions = {},
): { child: TrackedChildProcess; output: () => { stdout: string; stderr: string } } {
	const spawnOptions: SpawnOptions = {
		stdio: ["pipe", "pipe", "pipe"],
		detached: !IS_WINDOWS,
		shell: IS_WINDOWS,
		...options,
	};
	const child = (
		IS_WINDOWS && spawnOptions.shell
			? spawn(buildWindowsCommandLine(command, args), spawnOptions)
			: spawn(command, args, spawnOptions)
	) as TrackedChildProcess;
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	return { child, output: () => ({ stdout, stderr }) };
}

/**
 * 等待进程退出；`timeoutMs` 为 `null` 时无限等待。
 *
 * spawn 失败（如 ENOENT）只会触发 `error` 而没有 `exit`，同样按「已结束」返回，避免调用方
 * 一直等到超时。
 */
export function waitForExit(child: ChildProcess, timeoutMs: number | null = null): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return new Promise((resolveExit) => {
		let timer: NodeJS.Timeout | undefined;
		const cleanup = (): void => {
			if (timer !== undefined) clearTimeout(timer);
			child.off("exit", onDone);
			child.off("error", onDone);
		};
		const onDone = (): void => {
			cleanup();
			resolveExit(true);
		};
		timer =
			timeoutMs === null
				? undefined
				: setTimeout(() => {
						cleanup();
						resolveExit(false);
					}, timeoutMs);
		child.once("exit", onDone);
		child.once("error", onDone);
	});
}

/**
 * 进程组是否还有成员（POSIX）。僵尸进程在被回收前仍然算存活，这正是删除临时目录前必须
 * 确认的条件；`EPERM` 说明组存在但无权限，保守当作存活。
 */
export function processGroupAlive(groupId: number): boolean {
	try {
		process.kill(-groupId, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * 连子进程组一起杀掉，避免 `pnpm exec` 留下的 pi 进程占着临时目录。
 *
 * 返回强杀命令是否成功；这不代替后续的直接子进程 / 进程组退出确认。
 */
export function killTree(child: ChildProcess | null | undefined): boolean {
	if (child?.pid === undefined) return false;
	if (IS_WINDOWS) {
		const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
		return result.error === undefined && result.status === 0;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
		return true;
	} catch {
		return child.kill("SIGKILL");
	}
}

async function waitForGroupGone(groupId: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (!processGroupAlive(groupId)) return true;
		if (Date.now() >= deadline) return false;
		await delay(GROUP_POLL_INTERVAL_MS);
	}
}

/**
 * 回收一个被追踪的进程树，返回「是否确认已经全部退出」。
 *
 * 与简单 `child.kill()` 的区别：直接子进程退出不代表组空了（`pnpm` 退出后 `pi` 可能还在跑），
 * 所以先看组是否存活，必要时整组强杀；强杀后还要等到组消失才返回。
 */
export async function reapTree(
	child: ChildProcess | null | undefined,
	options: ReapTreeOptions = {},
): Promise<boolean> {
	const { exitGraceMs = DEFAULT_EXIT_GRACE_MS, killGraceMs = DEFAULT_KILL_GRACE_MS } = options;
	if (child === null || child === undefined) return true;
	const pid = child.pid;
	if (pid === undefined) return true;

	const exited = await waitForExit(child, exitGraceMs);
	if (IS_WINDOWS) {
		// 没有进程组可轮询；强杀失败或直接子进程未确认退出都不能报告回收成功。
		if (!exited) {
			const killed = killTree(child);
			const directExited = await waitForExit(child, killGraceMs);
			return killed && directExited;
		}
		return true;
	}

	if (!exited || processGroupAlive(pid)) {
		killTree(child);
		await waitForExit(child, killGraceMs);
	}
	return waitForGroupGone(pid, killGraceMs);
}

/**
 * 向被追踪进程的 stdin 写入数据，写之前注册 error 监听。
 *
 * 子进程提前退出时 write/end 可能产生 EPIPE；监听保留到流销毁，错误统一交给调用方的失败路径，
 * 不会成为绕过清理逻辑的未处理 stream error。
 */
export function writeTrackedStdin(child: { stdin: Writable }, data: string, onError: (error: Error) => void): void {
	child.stdin.on("error", onError);
	child.stdin.write(data);
}

/**
 * 跑一条非交互命令（stdin 立即关闭），带可选超时。
 *
 * 超时时**先回收整棵树再抛错**，这样调用方 catch 之后立刻删临时目录是安全的。
 * 返回值 `{ status, signal, stdout, stderr }` 与 `spawnSync` 的形状一致，便于替换。
 */
export async function runTracked(
	command: string,
	args: string[],
	options: RunTrackedOptions = {},
): Promise<TrackedResult> {
	const { timeoutMs = 0, exitGraceMs = 0, killGraceMs = DEFAULT_KILL_GRACE_MS, ...spawnOptions } = options;
	const { child, output } = spawnTracked(command, args, spawnOptions);
	let spawnError: Error | undefined;
	child.on("error", (error) => {
		spawnError = error;
	});
	if (child.stdin !== null) {
		// 子进程提前退出时写 stdin 会 EPIPE，这里只关心命令本身的结果。
		child.stdin.on("error", () => {});
		child.stdin.end();
	}

	const finished = await waitForExit(child, timeoutMs > 0 ? timeoutMs : null);
	if (!finished) {
		const reaped = await reapTree(child, { exitGraceMs, killGraceMs });
		const { stdout, stderr } = output();
		throw new TrackedProcessError(
			`${command} ${args.join(" ")} 超过 ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`} 未结束，` +
				`已强杀进程树${reaped ? "" : "（未能确认后代退出）"}：\n${(stderr || stdout).trim()}`,
			{ stdout, stderr, timedOut: true },
		);
	}
	if (spawnError !== undefined) {
		throw new TrackedProcessError(`无法执行 ${command}：${spawnError.message}`, output());
	}
	return { status: child.exitCode, signal: child.signalCode, ...output() };
}
