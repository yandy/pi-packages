import { bwrapBackend } from "./bwrap";
import { landlockBackend } from "./landlock";
import { seatbeltBackend } from "./seatbelt";
import type { BackendHooks, PlatformBackend, RunnerKind, RunnerPolicy, SelectedRunner } from "./types";
import { windowsAclBackend, windowsAclRunnerArgv } from "./windows-acl";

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
export function selectRunner(probeTimeoutMs: number, hooks: import("./types").BackendHooks = {}): SelectedRunner {
	cachedVerdict ??= chainVerdict(probeTimeoutMs, hooks);
	return cachedVerdict;
}

function chainVerdict(probeTimeoutMs: number, hooks: import("./types").BackendHooks): SelectedRunner {
	const chain = chainFor((hooks.platform ?? process.platform) as NodeJS.Platform);
	for (const backend of chain) {
		if (!backend.prepare(hooks).ok) continue;
		const enforcement = backend.probe?.(hooks, probeTimeoutMs) ?? backend.enforcement;
		if (enforcement !== "unusable") return { runner: backend.kind, enforcement };
	}
	return { runner: "unavailable" };
}

/**
 * 过渡入口：已选中后端的调用前缀。confine 直接使用 `prepare`；本函数只服务尚未迁到后端定义的调用方。
 */
export function runnerInvocation(
	selected: SelectedRunner & { runner: RunnerKind },
	policy: RunnerPolicy,
	hooks: BackendHooks = {},
	availability?: { node: string; runner: string },
): string[] {
	if (selected.runner === "windows-acl" && availability !== undefined) return windowsAclRunnerArgv(policy, availability);
	const prepared = backendFor(selected.runner).prepare(hooks);
	if (!prepared.ok) throw new Error("windows-acl is unavailable: missing runner file, koffi, or a node executable");
	return prepared.argvPrefix(policy);
}
