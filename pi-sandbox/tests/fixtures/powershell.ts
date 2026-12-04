// pi-sandbox/tests/fixtures/powershell.ts
/**
 * PowerShell resolution for the Windows-only test suites.
 *
 * Two host quirks make the naive "scan PATH with `existsSync`" approach wrong,
 * and both are invisible on CI (`windows-latest` installs pwsh 7 as a normal
 * directory) while breaking a developer machine:
 *
 *  - pwsh 7 installed from the Store is exposed as an **app-execution alias**
 *    under `…\WindowsApps\Microsoft.PowerShell_<hash>\pwsh.exe`. It is a
 *    reparse point, so `existsSync` reports false and `realpathSync` throws
 *    EACCES, while `lstatSync` and executing it by full path both work. A
 *    PATH scan that trusts `existsSync` therefore silently degrades to Windows
 *    PowerShell 5.1 even though pwsh 7 is installed.
 *  - that degradation then poisons module autoloading: a PSModulePath
 *    inherited from pwsh 7 contains PowerShell 7's module directory, and
 *    5.1 fails to load `Microsoft.PowerShell.Security` there ("The member
 *    Sddl is already present", TypeData collisions), so `Get-Acl`/`Set-Acl`
 *    are unavailable and every case that reads an SDDL fails.
 *
 * {@link resolvePowerShell} prefers pwsh 7 and recognizes aliases;
 * {@link powerShellEnv} strips PowerShell 7 module directories when the
 * resolved shell is 5.1. Together they make the Windows suites pass on a
 * machine like this one instead of only on CI.
 * @module
 */

import { lstatSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Windows PowerShell 5.1, always present on Windows; the last-resort fallback. */
const WINDOWS_POWERSHELL = join(
	process.env.SystemRoot ?? String.raw`C:\Windows`,
	"System32",
	"WindowsPowerShell",
	"v1.0",
	"powershell.exe",
);

/** PowerShell 7 module directories that break Windows PowerShell 5.1's autoload. */
const POWERSHELL_7_MODULE_DIR = /(?:windowsapps\\microsoft\.powershell_|PowerShell\\7\\)/iu;

/** A path that exists as itself (reparse points included), unlike `existsSync` on an alias. */
function exists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * The PowerShell to drive: `PI_SANDBOX_PS` when set, otherwise the first
 * `pwsh.exe` on PATH (any directory wins over 5.1, so pwsh 7 is preferred),
 * then the first `powershell.exe`, then System32's 5.1.
 * @returns The absolute path of the shell to spawn.
 */
export function resolvePowerShell(): string {
	const override = process.env.PI_SANDBOX_PS;
	if (override !== undefined && override.length > 0) return override;
	const dirs = (process.env.PATH ?? "").split(delimiter);
	for (const name of ["pwsh.exe", "powershell.exe"]) {
		for (const dir of dirs) {
			if (dir.length === 0) continue;
			const candidate = join(dir, name);
			if (exists(candidate)) return candidate;
		}
	}
	return WINDOWS_POWERSHELL;
}

/**
 * The environment to spawn {@link resolvePowerShell}'s result with.
 *
 * Only Windows PowerShell 5.1 needs adjusting: PowerShell 7's module
 * directories are removed from `PSModulePath` so 5.1 autoloads its own
 * `Microsoft.PowerShell.Security` instead of colliding with 7's type data.
 * @param shell - The resolved shell path.
 * @param base - The environment to derive from (defaults to `process.env`).
 * @returns A fresh environment record for the child process.
 */
export function powerShellEnv(shell: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	if (!/powershell\.exe$/iu.test(shell)) return env;
	const modulePath = env.PSModulePath;
	if (modulePath === undefined) return env;
	env.PSModulePath = modulePath
		.split(delimiter)
		.filter((entry) => !POWERSHELL_7_MODULE_DIR.test(entry))
		.join(delimiter);
	return env;
}

/**
 * A PowerShell single-quoted literal (`-Command` string concatenation).
 * @param value - The raw value to quote.
 * @returns The value wrapped in single quotes, inner quotes doubled.
 */
export function psLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}
