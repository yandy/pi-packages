import { hostFor as sharedHostFor, type Host as SharedHost } from "@yandy0725/pi-shared/host";

/**
 * Host adapter: operating-system facts come from `@yandy0725/pi-shared/host`; this file keeps only
 * the sandbox shell policy. Generic layers read the fields and never compare platform names;
 * `process.platform` is read only in `detectHost()`. Tests inject `hostFor(platform)`.
 *
 * Erasable TypeScript syntax only (no `enum`, `namespace`, or parameter properties).
 */

export type { DirContext, DirConventions, PathSemantics } from "@yandy0725/pi-shared/host";
export { posixPaths, win32Paths } from "@yandy0725/pi-shared/host";

export type Shell = "bash" | "powershell";

/** Tools other than the confinable shell are refused in confined modes (POSIX hosts never raise this). */
export class UnsupportedShellError extends Error {
	constructor(shell: string, confinable: readonly Shell[]) {
		super(
			`[sandbox: ${shell} is not supported in confined modes]\n` +
				`pi-sandbox-mxc confines commands through the ${confinable.join(" ")} tool(s) only — the command was NOT executed.\n` +
				`"danger-full-access" remains the only explicit bypass.`,
		);
		this.name = "UnsupportedShellError";
	}
}

/** Windows confined modes support pwsh only: bash is refused in every confined mode and never spawned. */
export class UnsupportedWindowsShellError extends Error {
	constructor(shell: string) {
		super(
			`[sandbox: ${shell} is not supported on Windows]\n` +
				`pi-sandbox-mxc confines Windows commands through the powershell tool only; use the powershell tool instead of bash — the command was NOT executed.\n` +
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

/** Host adapter: shared operating-system facts plus the MXC sandbox shell policy. */
export interface Host extends SharedHost {
	/** Shell tool names that may run in confined modes. */
	readonly confinableShells: readonly Shell[];
	/** Shell tool names that must be refused in confined modes; the tool layer registers them hidden. */
	readonly refusedShells: readonly Shell[];
	/** Whether the pwsh tool override is registered. */
	readonly registerPowerShellTool: boolean;
	/** The error thrown to the model when the shell is inside refusedShells. */
	unsupportedShellError(shell: string): Error;
	/** Terminate confined execution: POSIX signals the helper process group; Windows kills only the MXC helper. */
	killConfinedHelper(child: import("node:child_process").ChildProcess, signal: NodeJS.Signals): void;
	/** Base directory of the session temp root. */
	tempBaseDir(): string;
}

function createPosixHost(platform: NodeJS.Platform): Host {
	const shared = sharedHostFor(platform);
	return {
		// killTree is inherited from the shared adapter and reads `treeKill` through `this`;
		// callers must invoke it as a method of this host object.
		...shared,
		confinableShells: POSIX_CONFINABLE_SHELLS,
		refusedShells: [],
		registerPowerShellTool: false,
		unsupportedShellError: posixUnsupportedShellError,
		// Confined and unconfined execution both own a detached process group on POSIX.
		killConfinedHelper: shared.killTree,
		tempBaseDir: () => shared.userTempDir("pi-sandbox-mxc"),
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
		// Confined mode kills only the helper: its MXC job owns and cleans the workload tree.
		// Unconfined mode retains the shared killTree taskkill implementation and child fallback.
		killConfinedHelper: (child, signal) => {
			child.kill(signal);
		},
		tempBaseDir: () => shared.userTempDir("pi-sandbox-mxc"),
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
