import { getPowerShellConfig, type PowerShellOperations } from "@earendil-works/pi-coding-agent";
import { createSandboxShellOps, type ShellOpsOptions } from "./shell-ops";

/** Match pi's local PowerShell operations by requesting UTF-8 output. */
export const POWERSHELL_UTF8_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

const PACKAGED_POWERSHELL_PATH = /[\\/]WindowsApps[\\/](?:Microsoft\.PowerShell[^\\/]*[\\/])?pwsh\.exe$/i;

function isPackagedPowerShellPath(shell: string): boolean {
	return PACKAGED_POWERSHELL_PATH.test(shell);
}

function powershellSingleQuoted(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

export interface SandboxPowerShellOpts extends Omit<ShellOpsOptions, "shell"> {
	/** Test seam; production resolves the host configuration afresh for each exec. */
	powerShellConfig?: () => { shell: string; args: string[] };
	/** Test seam for the pi host's original LOCALAPPDATA; production reads process.env at exec time. */
	hostLocalAppData?: string;
}

export function createSandboxPowerShellOps(opts: SandboxPowerShellOpts): PowerShellOperations {
	const resolve = opts.powerShellConfig ?? getPowerShellConfig;
	return createSandboxShellOps({
		...opts,
		cwdErrorMessage: opts.cwdErrorMessage ?? "Cannot execute PowerShell commands.",
		shell: (command) => {
			const { shell, args } = resolve();
			const hostLocalAppData = opts.hostLocalAppData ?? process.env.LOCALAPPDATA;
			let localAppDataFix = "";
			if (
				opts.mode !== "danger-full-access" &&
				hostLocalAppData !== undefined &&
				hostLocalAppData.length > 0 &&
				isPackagedPowerShellPath(shell)
			) {
				localAppDataFix = `$env:LOCALAPPDATA = ${powershellSingleQuoted(hostLocalAppData)}\n`;
			}
			return [shell, ...args, `${POWERSHELL_UTF8_PREFIX}${localAppDataFix}${command}`];
		},
	});
}
