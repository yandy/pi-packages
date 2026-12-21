import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { assertShellAllowed } from "./confine";
import { detectHost } from "./host";
import { createSandboxShellOps, type ShellOpsOptions } from "./shell-ops";

/** Bash translation and confined-shell admission; all lifecycle behavior lives in shell-ops. */
export function createSandboxBashOps(opts: SandboxBashOpts): BashOperations {
	return createSandboxShellOps({
		...opts,
		shell: (command) => ["bash", "-c", command],
		guard: (mode) => assertShellAllowed("bash", opts.host ?? detectHost(), mode),
	});
}

export type SandboxBashOpts = Omit<ShellOpsOptions, "shell" | "guard">;
export type { SpawnFn } from "./shell-ops";
