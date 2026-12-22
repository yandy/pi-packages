import { prepareMxcBackend, probeMxcBackend } from "./runtime-version";
import type { PlatformBackend } from "./types";

const EXTRA_ROOTS = { toolStorage: true, configuredDirs: true } as const;

export const seatbeltBackend: PlatformBackend = {
	kind: "seatbelt",
	platforms: ["darwin"],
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
	prepare: (hooks) => prepareMxcBackend("seatbelt", hooks, false),
	probe: (hooks, timeoutMs) => probeMxcBackend("seatbelt", hooks, timeoutMs, seatbeltBackend.enforcement, false),
};
