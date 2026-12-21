import type { ConfinedSandboxMode } from "../policy";

/** The only MXC concrete backends supported by this extension. */
export type Backend = "processcontainer" | "bubblewrap" | "seatbelt";

/**
 * Both spellings of the protected project configuration root. The lexical path
 * must not be discarded when canonicalization resolves a link or a missing tail.
 */
export interface ProtectedProjectRoot {
	lexicalPath: string;
	canonicalPath: string;
}

/** Canonical policy prerequisites supplied by the extension before helper startup. */
export interface RunnerPolicy {
	mode: ConfinedSandboxMode;
	workspaceRoot: string;
	tempRoot: string;
	extraRoots: readonly string[];
	protectedProjectRoot?: ProtectedProjectRoot;
	probeTimeoutMs: number;
}

/**
 * Pure MXC request input. `command` is the complete argv array, including the
 * executable at index zero; it is not a pre-quoted command-line string.
 * Windows `volumeRoots` comes from the narrow logical-drive adapter. This layer
 * performs no probing, filesystem discovery or SDK process lifecycle calls.
 */
export interface ContainerRequestInput extends RunnerPolicy {
	backend: Backend;
	command: readonly string[];
	workingDirectory: string;
	environment: Readonly<Record<string, string | undefined>>;
	volumeRoots?: readonly string[];
}
