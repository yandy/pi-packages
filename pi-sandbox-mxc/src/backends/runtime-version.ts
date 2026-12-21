import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runMxcProbe } from "../runtime/mxc-probe.js";
import type {
	Backend,
	BackendHooks,
	BackendPreparation,
	MxcNodeRuntimeVersionFacts,
	RunnerPolicy,
	SandboxEnforcement,
} from "./types";

export interface MxcHelperRuntime {
	readonly node: string;
	readonly runner: string;
	readonly probe: string;
}

/**
 * ProcessContainer inherited stdio requires the fixes in Node 24.21+ or 26.8+.
 * Node 25 is unsupported, as is Bun even when it reports a compatible Node version.
 */
export function mxcNodeRuntimeSupported(): boolean;
export function mxcNodeRuntimeSupported(versions: MxcNodeRuntimeVersionFacts): boolean;
export function mxcNodeRuntimeSupported(nodeVersion: string | undefined, bunVersion?: string): boolean;
export function mxcNodeRuntimeSupported(
	...args: [] | [versions: MxcNodeRuntimeVersionFacts] | [nodeVersion: string | undefined, bunVersion?: string]
): boolean {
	const [first, bunVersion] = args as [MxcNodeRuntimeVersionFacts | string | undefined, string?];
	const versions: MxcNodeRuntimeVersionFacts =
		args.length === 0 ? process.versions : typeof first === "object" ? first : { node: first, bun: bunVersion };
	if (versions.bun !== undefined || versions.node === undefined) return false;
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(versions.node);
	if (match === null) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major === 24) return minor >= 21;
	if (major === 26) return minor >= 8;
	return major >= 27;
}

function defaultNodeExecutable(): string | undefined {
	return process.versions.node !== undefined && process.versions.bun === undefined ? process.execPath : undefined;
}

/** Resolve the two standalone files and the Node executable without importing the SDK in this process. */
export function resolveMxcHelper(hooks: BackendHooks, windowsRuntime: boolean): MxcHelperRuntime | undefined {
	if (windowsRuntime && !mxcNodeRuntimeSupported(hooks.runtimeVersions ?? process.versions)) return undefined;
	const node = Object.hasOwn(hooks, "nodeExecutable") ? hooks.nodeExecutable : defaultNodeExecutable();
	if (node === undefined || node.length === 0) return undefined;
	const runner = hooks.runnerPath ?? fileURLToPath(new URL("../runtime/mxc-runner-entry.js", import.meta.url));
	const probe = hooks.probePath ?? fileURLToPath(new URL("../runtime/mxc-probe-entry.js", import.meta.url));
	const exists = hooks.existsSync ?? existsSync;
	if (!exists(runner) || !exists(probe)) return undefined;
	return { node, runner, probe };
}

/** The TypeScript seam passes policy only; the caller appends `--` and the full workload argv. */
export function mxcRunnerArgv(backend: Backend, policy: RunnerPolicy, runtime: MxcHelperRuntime): string[] {
	const args = [
		runtime.node,
		runtime.runner,
		"--backend",
		backend,
		"--workspace",
		policy.workspaceRoot,
		"--temp",
		policy.tempRoot,
		"--mode",
		policy.mode,
		"--probe-timeout",
		String(policy.probeTimeoutMs),
	];
	if (policy.mode === "workspace-write") {
		for (const root of policy.extraRoots) args.push("--writable", root);
		if (policy.protectedProjectRoot !== undefined) {
			args.push(
				"--protected",
				policy.protectedProjectRoot.lexicalPath,
				"--protected-canonical",
				policy.protectedProjectRoot.canonicalPath,
			);
		}
	}
	return args;
}

export function prepareMxcBackend(
	backend: Backend,
	hooks: BackendHooks,
	windowsRuntime: boolean,
): BackendPreparation {
	try {
		const runtime = resolveMxcHelper(hooks, windowsRuntime);
		if (runtime === undefined) {
			return { ok: false, detail: `${backend} MXC helper runtime is unavailable` };
		}
		return { ok: true, argvPrefix: (policy) => mxcRunnerArgv(backend, policy, runtime) };
	} catch {
		return { ok: false, detail: `${backend} MXC helper runtime could not be inspected` };
	}
}

/** Every probe/helper failure is terminal for this host's only candidate. */
export function probeMxcBackend(
	backend: Backend,
	hooks: BackendHooks,
	timeoutMs: number,
	enforcement: SandboxEnforcement,
	windowsRuntime: boolean,
): SandboxEnforcement | "unusable" {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return "unusable";
	try {
		const runtime = resolveMxcHelper(hooks, windowsRuntime);
		if (runtime === undefined) return "unusable";
		const verdict = hooks.probe?.(backend, timeoutMs) ?? runMxcProbe(backend, runtime, timeoutMs, hooks.spawnSync);
		return verdict.usable ? enforcement : "unusable";
	} catch {
		return "unusable";
	}
}
