import { hostFor as sharedHostFor, type Host as SharedHost } from "@yandy0725/pi-shared/host";

/**
 * Host adapter: the operating-system facts come from the shared adapter
 * (`@yandy0725/pi-shared/host`), this file keeps only the sandbox shell policy. Generic layers read
 * the fields and never compare platform names; `process.platform` is read only in `detectHost()`.
 * Tests that need another platform inject `hostFor(platform)`.
 *
 * Erasable TypeScript syntax only (no `enum`, `namespace`, or parameter properties): this file is
 * loaded natively by `node:worker_threads` through `src/session-temp.ts`.
 */

export type { DirContext, DirConventions, PathSemantics } from "@yandy0725/pi-shared/host";
export { posixPaths, win32Paths } from "@yandy0725/pi-shared/host";

export type Shell = "bash" | "powershell";

/** Tools other than the confinable shell are refused in confined modes (POSIX hosts never raise this). */
export class UnsupportedShellError extends Error {
	constructor(shell: string, confinable: readonly Shell[]) {
		super(
			`[sandbox: ${shell} is not supported in confined modes]\n` +
				`pi-sandbox confines commands through the ${confinable.join(" ")} tool(s) only — the command was NOT executed.\n` +
				`"danger-full-access" remains the only explicit bypass.`,
		);
		this.name = "UnsupportedShellError";
	}
}

/** Windows confined modes support pwsh only (Ruling 2): bash is refused in every confined mode and never spawned. */
export class UnsupportedWindowsShellError extends Error {
	constructor(shell: string) {
		super(
			`[sandbox: ${shell} is not supported on Windows]\n` +
				`pi-sandbox confines Windows commands through the powershell tool only; use the powershell tool instead of bash — the command was NOT executed.\n` +
				`bash stays fail-closed on Windows: enabling it explicitly does not unconfine it.\n` +
				`"danger-full-access" remains the only explicit bypass.`,
		);
		this.name = "UnsupportedWindowsShellError";
	}
}

const POSIX_CONFINABLE_SHELLS: readonly Shell[] = ["bash", "powershell"];

function posixUnsupportedShellError(shell: string): Error {
	return new UnsupportedShellError(shell, POSIX_CONFINABLE_SHELLS);
}

/** Host adapter: the shared operating-system facts plus the sandbox shell policy. */
export interface Host extends SharedHost {
	/** Shell tool names that may run in confined modes. */
	readonly confinableShells: readonly Shell[];
	/** Shell tool names that must be refused in confined modes. */
	readonly refusedShells: readonly Shell[];
	/** Whether the pwsh tool override is registered. */
	readonly registerPowerShellTool: boolean;
	/** The error thrown to the model when the shell is inside refusedShells. */
	unsupportedShellError(shell: string): Error;
	/** Base directory of the session temp root. */
	tempBaseDir(): string;
}

function createPosixHost(platform: NodeJS.Platform): Host {
	const shared = sharedHostFor(platform);
	return {
		// killTree is inherited from the shared adapter: it reads `treeKill` through `this`, so it has
		// to be called as a method of this host object and never destructured.
		...shared,
		confinableShells: POSIX_CONFINABLE_SHELLS,
		refusedShells: [],
		registerPowerShellTool: false,
		unsupportedShellError: posixUnsupportedShellError,
		tempBaseDir: () => shared.userTempDir("pi-sandbox"),
	};
}

function createWindowsHost(): Host {
	const shared = sharedHostFor("win32");
	return {
		...shared,
		confinableShells: ["powershell"],
		refusedShells: ["bash"],
		registerPowerShellTool: true,
		unsupportedShellError: (shell) => new UnsupportedWindowsShellError(shell),
		// win32 has no process groups: killing the runner closes the Job and the confined descendants
		// die with it (spec §4.7).
		killTree: (child, signal) => {
			child.kill(signal);
		},
		tempBaseDir: () => shared.userTempDir("pi-sandbox"),
	};
}

const hosts = new Map<NodeJS.Platform, Host>();

/** Host adapter of a platform; the same platform returns the same object. Every non-win32 platform uses POSIX semantics. */
export function hostFor(platform: NodeJS.Platform): Host {
	let host = hosts.get(platform);
	if (host === undefined) {
		host = platform === "win32" ? createWindowsHost() : createPosixHost(platform);
		hosts.set(platform, host);
	}
	return host;
}

/** Host adapter of the running process; cached at module level and re-evaluated when `/reload` re-imports. */
export function detectHost(): Host {
	return hostFor(process.platform);
}
