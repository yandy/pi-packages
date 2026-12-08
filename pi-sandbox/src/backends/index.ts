import { bwrapBackend } from "./bwrap";
import { landlockBackend } from "./landlock";
import { seatbeltBackend } from "./seatbelt";
import type { BackendHooks, PlatformBackend, RunnerKind, SandboxBackend, SelectedRunner } from "./types";
import { windowsAclBackend } from "./windows-acl";

export * from "./types";
export { customRunnerBackend, type CustomRunnerConfig } from "./custom";

/** 全部后端，顺序即平台链上的探测顺序。 */
export const BACKENDS: readonly PlatformBackend[] = [bwrapBackend, landlockBackend, seatbeltBackend, windowsAclBackend];

/** 某个平台的候选链；没有任何后端声明的平台得到空链，选型结果为 unavailable。 */
export function chainFor(platform: NodeJS.Platform): readonly PlatformBackend[] {
	return BACKENDS.filter((backend) => backend.platforms.includes(platform));
}

export function backendFor(kind: RunnerKind): PlatformBackend {
	const backend = BACKENDS.find((candidate) => candidate.kind === kind);
	if (backend === undefined) throw new Error(`unknown sandbox backend: ${kind}`);
	return backend;
}

let cachedVerdict: SelectedRunner | undefined;

/** 清探测缓存（测试用；生产进程内探测只做一次）。 */
export function resetRunnerCache(): void {
	cachedVerdict = undefined;
}

/**
 * 平台链选择（spec §3）：沿链取首个可解析（`prepare`）且功能探测通过（或没有探测）的后端；
 * 全不可用或链为空 → unavailable（调用方必须抛错，绝不裸跑）。
 */
export function selectRunner(probeTimeoutMs: number, hooks: BackendHooks = {}): SelectedRunner {
	cachedVerdict ??= chainVerdict(probeTimeoutMs, hooks);
	return cachedVerdict;
}

function chainVerdict(probeTimeoutMs: number, hooks: BackendHooks): SelectedRunner {
	const chain = chainFor((hooks.platform ?? process.platform) as NodeJS.Platform);
	for (const backend of chain) {
		if (!backend.prepare(hooks).ok) continue;
		const enforcement = backend.probe?.(hooks, probeTimeoutMs) ?? backend.enforcement;
		if (enforcement !== "unusable") return { runner: backend.kind, enforcement };
	}
	return { runner: "unavailable" };
}

export interface BackendGovernance {
	/** 进程侧：受限命令的 argv 与额外根。 */
	readonly process: SandboxBackend;
	/** 围栏侧：进程内 write/edit 的路径检查。 */
	readonly fence: PlatformBackend;
}

const hasCustomRunner = (runnerCommand: readonly string[] | null | undefined): boolean => (runnerCommand?.length ?? 0) > 0;

/** 围栏侧后端：自定义 runner 与没有任何后端的平台都按 bwrap 行；不探测 runner，配置加载也可调用。 */
export function fenceBackendFor(
	platform: NodeJS.Platform,
	runnerCommand: readonly string[] | null | undefined,
): PlatformBackend {
	if (hasCustomRunner(runnerCommand)) return backendFor("bwrap");
	return chainFor(platform)[0] ?? backendFor("bwrap");
}

/** 进程侧后端：实际选中的后端；没有可用后端时取平台链首位（命令随后即被拒绝，能力行只用于装配参数）。 */
export function processBackendFor(platform: NodeJS.Platform, selected: SelectedRunner): SandboxBackend {
	if (selected.runner !== "unavailable") return backendFor(selected.runner);
	return chainFor(platform)[0] ?? backendFor("bwrap");
}

/** 一次调用的两侧后端；自定义 runner 的两侧能力行都与 bwrap 相同。 */
export function resolveGovernance(
	platform: NodeJS.Platform,
	runnerCommand: readonly string[] | null | undefined,
	selected: SelectedRunner,
): BackendGovernance {
	return {
		process: hasCustomRunner(runnerCommand) ? backendFor("bwrap") : processBackendFor(platform, selected),
		fence: fenceBackendFor(platform, runnerCommand),
	};
}
