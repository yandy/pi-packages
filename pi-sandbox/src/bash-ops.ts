import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { createSandboxShellOps, type ShellOpsOptions } from "./shell-ops";

/** bash 的受限 ops：公共执行路径见 shell-ops。 */
export function createSandboxBashOps(opts: SandboxBashOpts): BashOperations {
	return createSandboxShellOps({
		...opts,
		shell: (command) => ["bash", "-c", command],
	});
}

/** bash ops 的构造参数：shell 翻译由本模块钉死。 */
export type SandboxBashOpts = Omit<ShellOpsOptions, "shell">;

export type { SpawnFn } from "./shell-ops";
