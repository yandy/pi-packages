import { prepareMxcBackend, probeMxcBackend } from "./runtime-version";
import type { PlatformBackend } from "./types";

const EXTRA_ROOTS = { toolStorage: true, configuredDirs: true } as const;

export const bubblewrapBackend: PlatformBackend = {
	kind: "bubblewrap",
	platforms: ["linux"],
	enforcement: "partial",
	supportsProjectConfig: true,
	processExtraRoots: EXTRA_ROOTS,
	fenceExtraRoots: EXTRA_ROOTS,
	denialSignatures: ["permission denied", "operation not permitted", "read-only file system"],
	failureRules: [
		{ allowedExitCodes: [127], fatalSignatures: ["sandbox-mxc-run: "] },
		{ allowedExitCodes: [125], fatalSignatures: ["sandbox-mxc-result-unknown: "] },
	],
	discoversGpuDevices: false,
	prepare: (hooks) => prepareMxcBackend("bubblewrap", hooks, false),
	probe: (hooks, timeoutMs) =>
		probeMxcBackend("bubblewrap", hooks, timeoutMs, bubblewrapBackend.enforcement, false),
};
