import {
	grantArgs,
	LAUNCHER_BIN,
	LAUNCHER_FAILURE_EXIT,
	launcherPath,
	probe as probeLandlockLauncher,
} from "@deepseek-ai/node-addon-system/landlock-run";
import { ALL_EXTRA_ROOTS, type PlatformBackend, type RunnerPolicy } from "./types";

export { LAUNCHER_BIN, LAUNCHER_FAILURE_EXIT };

/** Landlock 允许清单：readOnly / + readWrite /dev/null（workspace-write 追加会话 temp 根、工作区与 extraRoots）。 */
export function landlockProfileArgs(policy: RunnerPolicy): string[] {
	const readWrite = ["/dev/null", ...(policy.gpuDevices ?? [])];
	if (policy.mode === "workspace-write") {
		readWrite.push(policy.tempRoot, policy.workspaceRoot, ...(policy.extraRoots ?? []));
	}
	return grantArgs({ readOnly: ["/"], readWrite });
}

export const landlockBackend: PlatformBackend = {
	kind: "landlock",
	platforms: ["linux"],
	// 缺省值只在选型期被探测结论覆盖：较旧的 Landlock ABI 是 partial enforcement。
	enforcement: "full",
	// Landlock rules are an allow-list union; there is no deny rule to subtract a child tree.
	supportsProjectConfig: false,
	processExtraRoots: ALL_EXTRA_ROOTS,
	fenceExtraRoots: ALL_EXTRA_ROOTS,
	denialSignatures: ["permission denied"],
	failureRules: [
		{
			allowedExitCodes: [LAUNCHER_FAILURE_EXIT],
			fatalSignatures: [`${LAUNCHER_BIN}: `],
			informationalLines: [`${LAUNCHER_BIN}: partial enforcement (older Landlock ABI)`],
		},
	],
	discoversGpuDevices: true,
	prepare: (hooks) => ({
		ok: true,
		argvPrefix: (policy) => [(hooks.launcherPath ?? launcherPath)(), ...landlockProfileArgs(policy)],
	}),
	probe: (hooks, timeoutMs) => {
		const launcher = (hooks.launcherPath ?? launcherPath)();
		const probe = hooks.probeLandlock ?? ((l: string, t: number) => probeLandlockLauncher(l, { timeoutMs: t }));
		return probe(launcher, timeoutMs);
	},
};
