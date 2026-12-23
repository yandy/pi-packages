import {
	backendFor,
	selectRunner,
	type BackendHooks,
	type RunnerFailureRule,
	type RunnerPolicy,
	type SandboxEnforcement,
	type SelectedRunner,
} from "./backends";
import type { Host } from "./host";
import { canonicalPath, canonicalRoots, type ConfinedSandboxMode, type SandboxMode } from "./policy";
import { canonicalProjectConfigDir, projectConfigDir, ProtectedRootUnsafeError } from "./protected";

export type { RunnerFailureRule };

export interface ConfinedArgv {
	argv: string[];
	enforcement: SandboxEnforcement;
	/** Backend-specific denial output used only for labels, ledger entries and escalation hints. */
	denialSignatures: readonly string[];
	runnerFailureRules: readonly RunnerFailureRule[];
}

export type RunnerFailurePhase = "host" | "startup" | "result-unknown";

/** A confined command cannot be started reliably, or its admitted result cannot be obtained. */
export class SandboxUnavailableError extends Error {
	constructor(mode: ConfinedSandboxMode, detail?: string, phase: RunnerFailurePhase = "startup") {
		let message: string;
		if (phase === "result-unknown" && detail !== undefined) {
			message = `SANDBOX_UNAVAILABLE (${mode}): the MXC helper could not obtain the terminal result after workload admission; the command may have run and its terminal result is unknown: ${detail}`;
		} else if (phase === "startup" && detail !== undefined) {
			message = `SANDBOX_UNAVAILABLE (${mode}): the MXC helper failed before confirming workload startup; the command was not reliably started: ${detail}`;
		} else {
			const reason = phase === "host" && detail !== undefined ? `: ${detail}` : "";
			message = `SANDBOX_UNAVAILABLE (${mode}): no usable MXC sandbox runner on this host${reason}; the command was NOT executed. Install or repair @microsoft/mxc-sdk@1.2.0 and verify MXC host/runtime availability, or set mode "danger-full-access" explicitly to run unsandboxed.`;
		}
		super(message);
		this.name = "SandboxUnavailableError";
	}
}

/** Refuse a shell unsupported by this host in confined modes; danger is the explicit bypass. */
export function assertShellAllowed(shell: string, host: Host, mode: SandboxMode): void {
	if (host.refusedShells.some((refused) => refused === shell) && mode !== "danger-full-access") {
		throw host.unsupportedShellError(shell);
	}
}

export interface ConfineOptions {
	/** Cached or injected selection. Missing selection performs the bounded MXC host probe. */
	selected?: SelectedRunner;
	probeTimeoutMs?: number;
	hooks?: BackendHooks;
	/** Additional writable roots; canonicalized and deduplicated with workspace and temp policy inputs. */
	extraRoots?: readonly string[];
	/** The already-prepared per-session temp root, shared with TMPDIR/TMP/TEMP in every mode. */
	tempRoot: string;
}

/** Build the sole MXC helper invocation; this layer never spawns or retries a workload. */
export function confine(
	argv: readonly string[],
	mode: ConfinedSandboxMode,
	workspaceRoot: string,
	opts: ConfineOptions,
): ConfinedArgv {
	const canonicalWorkspace = canonicalPath(workspaceRoot);
	if (mode === "workspace-write" && /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(workspaceRoot)) {
		const unsafe = new ProtectedRootUnsafeError(workspaceRoot, "workspace path contains unsafe parent segments");
		throw new SandboxUnavailableError(mode, unsafe.message);
	}
	const protectedLexical = mode === "workspace-write" ? projectConfigDir(workspaceRoot) : null;
	const protectedCanonical = mode === "workspace-write" ? canonicalProjectConfigDir(workspaceRoot) : null;
	const policy: RunnerPolicy = {
		mode,
		workspaceRoot: canonicalWorkspace,
		tempRoot: canonicalPath(opts.tempRoot),
		extraRoots: canonicalRoots(opts.extraRoots ?? []),
		protectedProjectRoot:
			protectedLexical === null || protectedCanonical === null
				? undefined
				: { lexicalPath: protectedLexical, canonicalPath: protectedCanonical },
		probeTimeoutMs: opts.probeTimeoutMs ?? 5000,
	};
	const hooks = opts.hooks ?? {};
	const selected = opts.selected ?? selectRunner(policy.probeTimeoutMs, hooks);
	if (selected.runner === "unavailable") {
		throw new SandboxUnavailableError(mode, selected.detail, "host");
	}
	const backend = backendFor(selected.runner);
	const prepared = backend.prepare(hooks);
	if (!prepared.ok) throw new SandboxUnavailableError(mode, prepared.detail, "host");
	let prefix: string[];
	try {
		prefix = prepared.argvPrefix(policy);
	} catch (error) {
		if (error instanceof ProtectedRootUnsafeError) throw new SandboxUnavailableError(mode, error.message);
		throw error;
	}
	return {
		argv: [...prefix, "--", ...argv],
		enforcement: selected.enforcement,
		denialSignatures: backend.denialSignatures,
		runnerFailureRules: backend.failureRules,
	};
}

/** Match MXC helper failures before denial labels; workload exit codes without helper signatures pass through. */
export function classifyRunnerFailure(
	exitCode: number | null,
	stderr: string,
	rules: readonly RunnerFailureRule[],
): string | undefined {
	if (exitCode === null || exitCode === 0) return undefined;
	for (const rule of rules) {
		if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(exitCode)) continue;
		const informational = new Set((rule.informationalLines ?? []).map((line) => line.toLowerCase()));
		for (const line of stderr.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.length === 0 || informational.has(trimmed.toLowerCase())) continue;
			const lower = trimmed.toLowerCase();
			for (const signature of rule.fatalSignatures) {
				if (lower.includes(signature.toLowerCase())) return trimmed;
			}
		}
	}
	return undefined;
}

/** Denial output is only a classification signal, never an enforcement decision. */
export function classifyDenial(exitCode: number | null, stderr: string, signatures: readonly string[]): boolean {
	if (exitCode === null || exitCode === 0) return false;
	const lower = stderr.toLowerCase();
	return signatures.some((signature) => lower.includes(signature.toLowerCase()));
}
