import { detectHost } from "../host";
import { bubblewrapBackend } from "./bubblewrap";
import { processcontainerBackend } from "./processcontainer";
import { seatbeltBackend } from "./seatbelt";
import type { Backend, BackendHooks, PlatformBackend, SelectedRunner } from "./types";

export * from "./types";
export { bubblewrapBackend } from "./bubblewrap";
export { processcontainerBackend } from "./processcontainer";
export { seatbeltBackend } from "./seatbelt";

export const BACKENDS: readonly PlatformBackend[] = [processcontainerBackend, bubblewrapBackend, seatbeltBackend];

export function chainFor(platform: NodeJS.Platform): readonly PlatformBackend[] {
	return BACKENDS.filter((backend) => backend.platforms.includes(platform));
}

export function backendFor(kind: Backend): PlatformBackend {
	const backend = BACKENDS.find((candidate) => candidate.kind === kind);
	if (backend === undefined) throw new Error(`unknown sandbox backend: ${String(kind)}`);
	return backend;
}

/**
 * Select the sole MXC mechanism declared for the host. Preparation, helper and
 * probe failures all produce unavailable; no alternate execution mechanism exists.
 */
export function selectRunner(probeTimeoutMs: number, hooks: BackendHooks = {}): SelectedRunner {
	const platform = hooks.platform ?? detectHost().platform;
	const chain = chainFor(platform);
	if (chain.length !== 1) return { runner: "unavailable" };
	const backend = chain[0];
	if (!backend.prepare(hooks).ok) return { runner: "unavailable" };
	const enforcement = backend.probe(hooks, probeTimeoutMs);
	return enforcement === "unusable"
		? { runner: "unavailable" }
		: { runner: backend.kind, enforcement };
}
