import { getPowerShellConfig, type PowerShellOperations } from "@earendil-works/pi-coding-agent";
import { createSandboxShellOps, type ShellOpsOptions } from "./shell-ops";

/** Match pi's local PowerShell operations by requesting UTF-8 output. */
export const POWERSHELL_UTF8_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

export interface SandboxPowerShellOpts extends Omit<ShellOpsOptions, "shell"> {
	/** Test seam; production resolves the host configuration afresh for each exec. */
	powerShellConfig?: () => { shell: string; args: string[] };
}

export function createSandboxPowerShellOps(opts: SandboxPowerShellOpts): PowerShellOperations {
	const resolve = opts.powerShellConfig ?? getPowerShellConfig;
	return createSandboxShellOps({
		...opts,
		cwdErrorMessage: opts.cwdErrorMessage ?? "Cannot execute PowerShell commands.",
		shell: (command) => {
			const { shell, args } = resolve();
			return [shell, ...args, `${POWERSHELL_UTF8_PREFIX}${command}`];
		},
	});
}
