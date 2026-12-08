import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { getSandboxConfig } from "../../config";
import { processPermissionState } from "../../permission";
import { canonicalPath, type SandboxMode } from "../../policy";

/**
 * 独立入口的路径。TypeScript 侧**不 import** `src/win32/release.js`（那是一个普通 ESM JS，
 * 在装出来的包里也必须能直接由 node 执行），只按路径 spawn 它。
 */
export const RELEASE_ENTRY = fileURLToPath(new URL("../../win32/release.js", import.meta.url));

/**
 * 入口每条 stdout 行是一个 JSON 报告：成功的目录带删除计数与复核计数（`notes` 只在复核计数非零时出现），
 * 被拒绝/失败的目录只有 `{ path, error }`。字段全部可选：报告来自被 spawn 的进程，不能被 TS 类型信任。
 */
export interface ReleaseReport {
	path: string;
	capabilityAcesRemoved?: number;
	denyAceRemoved?: boolean;
	residualLow?: number;
	residualAces?: number;
	unopenable?: number;
	unopenablePaths?: string[];
	notes?: string[];
	error?: string;
}

/** 一次入口运行的结果；`failure` 只在 spawn 本身失败时出现（进程根本没起来）。 */
export interface ReleaseRun {
	status: number | null;
	stdout: string;
	stderr: string;
	failure?: string;
}

/** 注入点：测试用假 spawn，生产用下面的 defaultReleaseSpawn。 */
export type ReleaseSpawn = (node: string, args: readonly string[]) => Promise<ReleaseRun>;

/**
 * 缺省实现必须是**异步** spawn：入口的成功路径要在释放后遍历整棵树复核（授权面大的目录可达数十秒），
 * spawnSync 会把宿主的事件循环连同 TUI 一起卡死。`close` 时结算（stdout/stderr 已读完）。
 */
const defaultReleaseSpawn: ReleaseSpawn = (node, args) =>
	new Promise((resolve) => {
		const child = spawn(node, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		// spawn 报错（ENOENT / EACCES）与 close 都可能到达：Promise 只认先到的那个。
		child.on("error", (error: Error) => resolve({ status: null, stdout: "", stderr: "", failure: error.message }));
		child.on("close", (code) => resolve({ status: code, stdout, stderr }));
	});

/**
 * 按空白切分命令参数，双引号内的空白保留（Windows 路径常带空格）；引号本身不进入结果，`""` 产出空参数。
 */
export function parseReleaseArgs(args: string): string[] {
	const result: string[] = [];
	let current = "";
	let quoted = false;
	let started = false;
	for (const char of args) {
		if (char === '"') {
			quoted = !quoted;
			started = true;
			continue;
		}
		if (!quoted && /\s/u.test(char)) {
			if (started) {
				result.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += char;
		started = true;
	}
	if (started) result.push(current);
	return result;
}

/**
 * 逐行解析入口的 stdout：非 JSON、非对象或缺少 `path` 的行一律丢弃（入口的失败输出不会伪装成报告）。
 */
export function parseReleaseReports(stdout: string): ReleaseReport[] {
	const reports: ReleaseReport[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (typeof parsed !== "object" || parsed === null) continue;
		if (typeof (parsed as { path?: unknown }).path !== "string") continue;
		reports.push(parsed as ReleaseReport);
	}
	return reports;
}

/** 两条拒绝文案（与 `src/win32/release.js` 的 NOT_A_ROOT / EMPTY_DACL 逐字一致，不 import 该文件）。 */
const NOT_A_ROOT = "not a sandbox authorization root";
const EMPTY_DACL = "releasing would leave an empty DACL";

/** 比较“同一目录”用：去掉尾部路径分隔符、统一成 `/`、忽略大小写（Windows 路径语义）。 */
function comparablePath(path: string): string {
	return path
		.replace(/[\\/]+$/u, "")
		.replace(/\\/gu, "/")
		.toLowerCase();
}

/** 以句号收尾；入口的报错文案自带句号（`… Access is denied.`），不能重复追加。 */
function sentence(text: string): string {
	return text.endsWith(".") ? text : `${text}.`;
}

/**
 * 把报告汇总成一条给 `ctx.ui.notify` 的文本。每行只讲一个目录，顺序与参数一致；级别取最严重的一档：
 * 有失败 → error，否则有复核项或被拒绝 → warning，否则 info。
 */
export function summarizeRelease(
	reports: readonly ReleaseReport[],
	context: { workspaceRoot: string; mode: SandboxMode },
): { text: string; level: "info" | "warning" | "error" } {
	const lines: string[] = [];
	const workspace = comparablePath(context.workspaceRoot);
	let failed = false;
	let warning = false;
	for (const report of reports) {
		if (report.error !== undefined) {
			if (report.error === NOT_A_ROOT || report.error === EMPTY_DACL) {
				lines.push(`${report.path}: not released — ${sentence(report.error)}`);
				warning = true;
			} else {
				lines.push(`${report.path}: failed — ${sentence(report.error)}`);
				failed = true;
			}
			continue;
		}
		const deny = report.denyAceRemoved === true ? "delete-deny ACE removed" : "no delete-deny ACE found";
		let line = `${report.path}: released — ${report.capabilityAcesRemoved ?? 0} capability ACE(s) removed, ${deny}.`;
		const residualLow = report.residualLow ?? 0;
		const residualAces = report.residualAces ?? 0;
		const unopenable = report.unopenable ?? 0;
		if (residualLow > 0 || residualAces > 0 || unopenable > 0) {
			line += ` Residual: ${residualLow} Low-labeled, ${residualAces} with capability ACEs, ${unopenable} unopenable.`;
			warning = true;
		}
		lines.push(line);
		// 释放当前 workspace 只是暂时的：下一条受限命令会重新授予它（workspace-write 才有授予面）。
		if (context.mode === "workspace-write" && comparablePath(report.path) === workspace) {
			lines.push(`${report.path} is the current workspace: the next confined command grants it again.`);
		}
	}
	const level = failed ? "error" : warning ? "warning" : "info";
	return { text: lines.join("\n"), level };
}

const USAGE =
	"Usage: /sandbox-release <absolute path> [<absolute path> …] — removes pi-sandbox's standing grant (capability ACEs, delete-deny ACE, Low label) from each directory.";

/** 入口不可用的原因：spawn 失败 > stderr > 退出码（`stderr.trim()` 为空串不算有信息）。 */
function releaseFailureDetail(run: ReleaseRun): string {
	if (run.failure !== undefined && run.failure.trim() !== "") return run.failure;
	const stderr = run.stderr.trim();
	if (stderr !== "") return stderr;
	return `exit ${run.status}`;
}

/** 有逐目录报告时，总体对账行使用的原因；空 stderr 不等于有诊断。 */
function unfinishedReleaseDetail(run: ReleaseRun): string {
	if (run.failure !== undefined) return run.failure;
	const stderr = run.stderr.trim();
	return stderr === "" ? "no error output" : stderr;
}

/** ctx 只需两个成员（与 permission.ts 的 NotifyUI 同形，但那边不导出）。 */
interface SandboxReleaseContext {
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	cwd?: string;
}

/** 释放已经运行后，任何摘要出口都不能让陈旧 ctx 或宿主 UI 错误冒泡。 */
function notifyBestEffort(ctx: SandboxReleaseContext, message: string, level: "info" | "warning" | "error"): void {
	try {
		ctx.ui.notify(message, level);
	} catch {
		// Fire-and-forget: the release result is already on disk.
	}
}

export interface SandboxReleaseDeps {
	spawn?: ReleaseSpawn;
	node?: string;
	/** 生效模式的取值器：缺省 = /permission 覆盖 > 配置默认（每次调用现读）。 */
	effectiveMode?: () => SandboxMode;
}

export function createSandboxReleaseCommand(deps: SandboxReleaseDeps = {}) {
	const runEntry = deps.spawn ?? defaultReleaseSpawn;
	const node = deps.node ?? process.execPath;
	const effectiveMode = deps.effectiveMode ?? (() => processPermissionState.override ?? getSandboxConfig().mode);
	return {
		description:
			"Remove pi-sandbox's standing Windows grant (capability ACEs, delete-deny ACE, Low label) from absolute directories",
		handler: async (args: string, ctx: SandboxReleaseContext): Promise<void> => {
			const paths = parseReleaseArgs(args);
			if (paths.length === 0) {
				ctx.ui.notify(USAGE, "error");
				return;
			}
			// 用 win32 语义判绝对路径：入口只在 Windows 上跑，参数也是 Windows 路径（POSIX 宿主上照样正确）。
			const relative = paths.filter((path) => !win32.isAbsolute(path));
			if (relative.length > 0) {
				ctx.ui.notify(`sandbox-release: paths must be absolute: ${relative.join(", ")}`, "error");
				return;
			}
			// ctx 的每个成员都是先 assertActive() 的取值器：会话替换 / reload 之后读取会抛。入口运行可达数十秒，
			// 这期间 reload 很常见，而释放一旦落盘就不可逆——所以 ctx 与生效模式必须在 await 之前读完：
			// 陈旧 ctx 应该在动手之前失败，而不是在动手之后把摘要连着结果一起丢掉。
			const workspaceRoot = canonicalPath(ctx.cwd ?? process.cwd());
			const mode = effectiveMode();
			const run = await runEntry(node, [RELEASE_ENTRY, ...paths]);
			const reports = parseReleaseReports(run.stdout);
			// 入口对每个目录都会写一行报告（含被拒绝/失败），退出码只在全部成功时为 0。所以“一行报告都没有”
			// 才是入口本身没跑起来/崩在输出之前——此时退出码与 stderr 才是唯一信息源，不能当成目录失败。
			if (reports.length === 0) {
				notifyBestEffort(ctx, `sandbox-release: release failed: ${releaseFailureDetail(run)}`, "error");
				return;
			}
			let { text, level } = summarizeRelease(reports, { workspaceRoot, mode });
			const hasSuccess = reports.some((report) => report.error === undefined);
			const unfinished = run.failure !== undefined || (run.status !== 0 && hasSuccess) || reports.length !== paths.length;
			if (unfinished) {
				text += `\nsandbox-release: the release entry did not finish: ${unfinishedReleaseDetail(run)} (${reports.length} of ${paths.length} directories reported, exit ${run.status})`;
				level = "error";
			}
			notifyBestEffort(ctx, text, level);
		},
	};
}
