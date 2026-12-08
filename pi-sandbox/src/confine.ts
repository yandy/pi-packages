import {
	BACKENDS,
	backendFor,
	customRunnerBackend,
	selectRunner,
	type BackendHooks,
	type RunnerFailureRule,
	type RunnerKind,
	type RunnerPolicy,
	type SandboxBackend,
	type SandboxEnforcement,
	type SelectedRunner,
} from "./backends";
import { discoverGpuDevices } from "./gpu";
import { hostFor, UnsupportedWindowsShellError } from "./host";
import { canonicalPath, canonicalRoots, type ConfinedSandboxMode, type SandboxMode } from "./policy";

export type { RunnerFailureRule };
export { UnsupportedWindowsShellError };

export interface ConfinedArgv {
	argv: string[];
	enforcement: SandboxEnforcement;
	/** 该后端的拒绝方言：被沙箱拒绝的文件效果在该后端下产生的 stderr 子串。 */
	denialSignatures: readonly string[];
	runnerFailureRules: readonly RunnerFailureRule[];
}

/** fail-closed：命令没有被执行。逃生门是显式配置 danger-full-access。 */
export class SandboxUnavailableError extends Error {
	constructor(mode: ConfinedSandboxMode, detail?: string) {
		super(
			detail
				? `SANDBOX_UNAVAILABLE (${mode}): sandbox runner failed before the command ran: ${detail}`
				: `SANDBOX_UNAVAILABLE (${mode}): no usable sandbox runner on this host; the command was NOT executed. Install bwrap (Linux) or set mode "danger-full-access" explicitly to run unsandboxed.`,
		);
		this.name = "SandboxUnavailableError";
	}
}

/** 每个后端自己的拒绝方言（禁止跨后端并集，spec §6）；来源是各后端定义。 */
export const DENIAL_SIGNATURES: Record<RunnerKind, readonly string[]> = Object.fromEntries(
	BACKENDS.map((backend) => [backend.kind, backend.denialSignatures]),
) as Record<RunnerKind, readonly string[]>;

export const RUNNER_FAILURE_RULES: Record<RunnerKind, readonly RunnerFailureRule[]> = Object.fromEntries(
	BACKENDS.map((backend) => [backend.kind, backend.failureRules]),
) as Record<RunnerKind, readonly RunnerFailureRule[]>;

/**
 * Windows 受限模式只支持 pwsh（Ruling 2）：bash 在任何受限模式下拒绝执行，绝不 spawn。
 * @param shell - 待执行的 shell 名（`"bash"` / `"powershell"`）。
 * @param platform - 宿平台（注入点）。
 * @param mode - 本次调用解析出的生效模式。
 */
export function assertShellAllowed(shell: string, platform: string, mode: SandboxMode): void {
	const host = hostFor(platform as NodeJS.Platform);
	if (host.refusedShells.some((refused) => refused === shell) && mode !== "danger-full-access") {
		throw host.unsupportedShellError(shell);
	}
}

export interface ConfineOptions {
	/** 预解析的 runner（测试注入 / 调用方缓存）；缺省时走 selectRunner。 */
	selected?: SelectedRunner;
	runnerCommand?: string[] | null;
	runnerFailureSignatures?: string[] | null;
	probeTimeoutMs?: number;
	hooks?: BackendHooks;
	/** workspace-write 下追加的可写根（生产来自 extraWritableDirs 配置）；此处统一 canonical 化并去重。 */
	extraRoots?: readonly string[];
	/**
	 * 会话 temp 根（spec 2026-12-02 §2）：workspace-write 下唯一的 temp 可写根，四个 runner 与围栏
	 * 共用；read-only profile 不读取。由 tools.ts 在每次调用前 ensure（存在、归当前用户所有）。
	 */
	tempRoot: string;
}

/**
 * 把 argv 包装进选中 runner 的策略调用（spec §2）。workspaceRoot 与 tempRoot 在此统一
 * canonical 化一次，profile 构造器保持纯净。
 */
export function confine(
	argv: readonly string[],
	mode: ConfinedSandboxMode,
	workspaceRoot: string,
	opts: ConfineOptions,
): ConfinedArgv {
	const policy: RunnerPolicy = {
		mode,
		workspaceRoot: canonicalPath(workspaceRoot),
		tempRoot: canonicalPath(opts.tempRoot),
		extraRoots: canonicalRoots(opts.extraRoots ?? []),
	};
	const hooks = opts.hooks ?? {};
	const discoverDevices = hooks.discoverGpuDevices ?? discoverGpuDevices;

	// 后端归属：配置了自定义 runner 就是它，否则是选型结果；选不出后端即 fail-closed。
	let backend: SandboxBackend;
	let enforcement: SandboxEnforcement;
	if (opts.runnerCommand && opts.runnerCommand.length > 0) {
		backend = customRunnerBackend({
			runnerCommand: opts.runnerCommand,
			runnerFailureSignatures: opts.runnerFailureSignatures ?? [],
		});
		enforcement = backend.enforcement;
	} else {
		const selected = opts.selected ?? selectRunner(opts.probeTimeoutMs ?? 5000, hooks);
		if (selected.runner === "unavailable") throw new SandboxUnavailableError(mode);
		backend = backendFor(selected.runner);
		enforcement = selected.enforcement;
	}
	// 注入即权威：hook 存在时 prepare 的结论就是结论（含显式失败），绝不回退真实探测。
	// 不可解析即 fail-closed 抛 SandboxUnavailableError，绝不构造跑不起来的 argv。
	const prepared = backend.prepare(hooks);
	if (!prepared.ok) throw new SandboxUnavailableError(mode, prepared.detail);
	if (backend.discoversGpuDevices) policy.gpuDevices = discoverDevices();
	return {
		argv: [...prepared.argvPrefix(policy), "--", ...argv],
		enforcement,
		denialSignatures: backend.denialSignatures,
		runnerFailureRules: backend.failureRules,
	};
}

/**
 * runner 失败判定（命令根本没跑，优先于 denial 检查）。
 * exit 门控 → 大小写不敏感整行相等剔除 informationalLines → 剩余行内
 * 大小写不敏感子串匹配 fatalSignatures。返回命中的 fatal 行。
 * exitCode 为 0/null（成功或被信号杀）永不判为 runner 失败。
 */
export function classifyRunnerFailure(
	exitCode: number | null,
	stderr: string,
	rules: readonly RunnerFailureRule[],
): string | undefined {
	if (exitCode === null || exitCode === 0) return undefined;
	for (const rule of rules) {
		if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(exitCode)) continue;
		const informational = new Set((rule.informationalLines ?? []).map((line) => line.toLowerCase()));
		for (const line of stderr.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			if (informational.has(trimmed.toLowerCase())) continue;
			const lower = trimmed.toLowerCase();
			for (const signature of rule.fatalSignatures) {
				if (lower.includes(signature.toLowerCase())) return trimmed;
			}
		}
	}
	return undefined;
}

/** denial 判定：非零 exit + 任一方言子串（大小写不敏感）出现在 stderr。 */
export function classifyDenial(exitCode: number | null, stderr: string, signatures: readonly string[]): boolean {
	if (exitCode === null || exitCode === 0) return false;
	const lower = stderr.toLowerCase();
	return signatures.some((signature) => lower.includes(signature.toLowerCase()));
}
