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
	/**
	 * Bubblewrap only: top-level host entries to mount read-only instead of a
	 * recursive "/". Must exclude /dev and /proc so the backend's private
	 * device and process mounts are not covered. The runner discovers these;
	 * the pure policy builder never inspects the host.
	 */
	readonly bubblewrapReadonlyRoots?: readonly string[];
}

export type SandboxEnforcement = "full" | "partial";

/** Bounded host diagnostics shared by successful and unavailable probe results. */
export interface BackendProbeResult {
	readonly enforcement: SandboxEnforcement | "unusable";
	readonly detail?: string;
	readonly warnings?: readonly string[];
}

/** A single host has exactly one MXC candidate; there is no alternate runner. */
export type SelectedRunner =
	| {
			readonly runner: Backend;
			readonly enforcement: SandboxEnforcement;
			readonly detail?: string;
			readonly warnings?: readonly string[];
	  }
	| { readonly runner: "unavailable"; readonly detail?: string; readonly warnings?: readonly string[] };

export interface ExtraRootCapability {
	readonly configuredDirs: boolean;
}

export interface RunnerFailureRule {
	readonly allowedExitCodes?: readonly number[];
	readonly fatalSignatures: readonly string[];
	readonly informationalLines?: readonly string[];
}

/** Strictly projected, safe output from the standalone host/request probe. */
export interface MxcProbeVerdict {
	readonly usable: boolean;
	readonly detail?: string;
	readonly warnings?: readonly string[];
}

export interface MxcNodeRuntimeVersionFacts {
	readonly node?: string;
	readonly bun?: string;
}

/** Test seams for helper resolution and the synchronous child-process probe boundary. */
export interface BackendHooks {
	readonly platform?: NodeJS.Platform;
	readonly nodeExecutable?: string;
	readonly runnerPath?: string;
	readonly probePath?: string;
	readonly runtimeVersions?: MxcNodeRuntimeVersionFacts;
	readonly existsSync?: (path: string) => boolean;
	readonly probe?: (backend: Backend, timeoutMs: number) => MxcProbeVerdict;
	readonly spawnSync?: typeof import("node:child_process").spawnSync;
}

export type BackendPreparation =
	| { readonly ok: true; readonly argvPrefix: (policy: RunnerPolicy) => string[] }
	| { readonly ok: false; readonly detail: string };

/** Mechanism facts plus the two generic runtime operations used by selection and confinement. */
export interface PlatformBackend {
	readonly kind: Backend;
	readonly platforms: readonly NodeJS.Platform[];
	readonly enforcement: SandboxEnforcement;
	readonly supportsProjectConfig: boolean;
	readonly processExtraRoots: ExtraRootCapability;
	readonly fenceExtraRoots: ExtraRootCapability;
	readonly denialSignatures: readonly string[];
	readonly failureRules: readonly RunnerFailureRule[];
	readonly discoversGpuDevices: boolean;
	prepare(hooks: BackendHooks): BackendPreparation;
	probe(hooks: BackendHooks, timeoutMs: number): BackendProbeResult;
}
