import { bwrapProfileArgs } from "./bwrap";
import { ALL_EXTRA_ROOTS, type RunnerFailureRule, type SandboxBackend } from "./types";

export interface CustomRunnerConfig {
	/** 运维覆盖：自定义 bwrap 兼容 runner argv。 */
	runnerCommand: readonly string[];
	/** 与 runnerCommand 成对配置的 runner 失败签名。 */
	runnerFailureSignatures: readonly string[];
}

/**
 * 自定义 runner 是运维覆盖的 bwrap 兼容 argv：profile 交给它自己解释，本包只负责拼接；
 * 额外根两侧都授予（授权面由配置者自己负责），拒绝方言覆盖 bwrap 与 landlock 两种。
 */
export function customRunnerBackend(config: CustomRunnerConfig): SandboxBackend {
	const failureRules: readonly RunnerFailureRule[] = [{ fatalSignatures: config.runnerFailureSignatures }];
	return {
		enforcement: "full",
		supportsProjectConfig: true,
		processExtraRoots: ALL_EXTRA_ROOTS,
		fenceExtraRoots: ALL_EXTRA_ROOTS,
		denialSignatures: ["read-only file system", "permission denied"],
		failureRules,
		discoversGpuDevices: true,
		prepare: () => ({ ok: true, argvPrefix: (policy) => [...config.runnerCommand, ...bwrapProfileArgs(policy)] }),
	};
}
