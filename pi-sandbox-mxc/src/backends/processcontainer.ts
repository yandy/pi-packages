import { prepareMxcBackend, probeMxcBackend } from "./runtime-version";
import type { PlatformBackend } from "./types";

const EXTRA_ROOTS = { toolStorage: false, configuredDirs: true } as const;

export const WINDOWS_TOOL_STORAGE_STATUS_LINE = "tool storage: not granted on Windows";
export const WINDOWS_TOOL_STORAGE_IGNORED_WARNING =
	"sandbox: toolStorage is ignored on Windows; add a concrete storage directory to extraWritableDirs if needed.";

export const processcontainerBackend: PlatformBackend = {
	kind: "processcontainer",
	platforms: ["win32"],
	enforcement: "partial",
	supportsProjectConfig: true,
	processExtraRoots: EXTRA_ROOTS,
	fenceExtraRoots: EXTRA_ROOTS,
	denialSignatures: ["access is denied", "access to the path", "permission denied", "operation not permitted"],
	failureRules: [
		{ allowedExitCodes: [127], fatalSignatures: ["sandbox-mxc-run: "] },
		{ allowedExitCodes: [125], fatalSignatures: ["sandbox-mxc-result-unknown: "] },
	],
	discoversGpuDevices: false,
	toolStorageStatusLine: WINDOWS_TOOL_STORAGE_STATUS_LINE,
	toolStorageIgnoredWarning: WINDOWS_TOOL_STORAGE_IGNORED_WARNING,
	prepare: (hooks) => prepareMxcBackend("processcontainer", hooks, true),
	probe: (hooks, timeoutMs) =>
		probeMxcBackend("processcontainer", hooks, timeoutMs, processcontainerBackend.enforcement, true),
};
