// @ts-check

import path from "node:path";
import { buildCommandLine } from "./argv.js";

/**
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} ContainerRequest
 * @typedef {import("../backends/types.js").Backend} Backend
 * @typedef {import("../backends/types.js").ContainerRequestInput} ContainerRequestInput
 * @typedef {import("../backends/types.js").ProtectedProjectRoot} ProtectedProjectRoot
 * @typedef {Readonly<Record<string, string | undefined>>} Environment
 * @typedef {object} BackendDefinition
 * @property {"win32" | "posix"} commandLineStyle
 * @property {(input: ContainerRequestInput) => NonNullable<ContainerRequest["filesystem"]>} filesystem
 * @property {(environment: Environment) => Environment} environment
 * @property {(label: string, value: string) => string} normalizePath
 * @property {() => NonNullable<ContainerRequest["network"]>} network
 * @property {() => NonNullable<ContainerRequest["containment"]>} containment
 * @property {(() => NonNullable<ContainerRequest["ui"]>) | undefined} ui
 */

/** @param {string} message */
function policyError(message) {
	return new Error(`sandbox-mxc startup policy: ${message}`);
}

/** @param {string} label @param {unknown} value @param {RegExp} parentSegments */
function validatePolicyPath(label, value, parentSegments) {
	if (typeof value !== "string" || value.length === 0) {
		throw policyError(`${label} must be a non-empty absolute canonical path`);
	}
	if (parentSegments.test(value)) {
		throw policyError(`${label} must not contain .. path segments: ${value}`);
	}
	return value;
}

/**
 * Windows accepts only absolute drive/UNC paths. Parent traversal is rejected
 * before lexical cleanup so this layer never resolves `link/..` out of order.
 * @param {string} label
 * @param {string} value
 */
function normalizeWindowsPath(label, value) {
	const raw = validatePolicyPath(label, value, /(?:^|[\\/])\.\.(?=[\\/]|$)/u);
	let withoutPrefix = raw;
	if (/^\\\\\?\\UNC\\/iu.test(withoutPrefix)) withoutPrefix = `\\\\${withoutPrefix.slice(8)}`;
	else if (/^\\\\\?\\[a-z]:/iu.test(withoutPrefix)) withoutPrefix = withoutPrefix.slice(4);
	let normalized = path.win32.normalize(withoutPrefix);
	const root = path.win32.parse(normalized).root;
	const hasVolumeRoot = /^[a-z]:\\$/iu.test(root) || /^\\\\[^\\]+\\[^\\]+\\$/u.test(root);
	if (!path.win32.isAbsolute(normalized) || !hasVolumeRoot) {
		throw policyError(`${label} must be an absolute Windows path with a drive or UNC share root: ${value}`);
	}
	while (normalized.length > root.length && /[\\/]$/u.test(normalized)) normalized = normalized.slice(0, -1);
	return normalized;
}

/** @param {string} label @param {string} value */
function normalizePosixPath(label, value) {
	const raw = validatePolicyPath(label, value, /(?:^|\/)\.\.(?=\/|$)/u);
	if (!path.posix.isAbsolute(raw)) throw policyError(`${label} must be an absolute POSIX path: ${value}`);
	return raw;
}

/** Canonical spelling for comparing policy roots without changing the emitted path. @param {string} value */
function comparablePosixRoot(value) {
	const normalized = path.posix.normalize(value).replace(/^\/+/u, "/");
	return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

/** @param {readonly string[]} values */
function dedupePosix(values) {
	return [...new Set(values)];
}

/** @param {readonly string[]} values */
function dedupeWindows(values) {
	/** @type {Map<string, string>} */
	const seen = new Map();
	for (const value of values) {
		const key = value.toLowerCase();
		if (!seen.has(key)) seen.set(key, value);
	}
	return [...seen.values()];
}

/** @param {string} candidate @param {string} root */
function isWithinPosix(candidate, root) {
	return candidate === root || candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** @param {string} candidate @param {string} root */
function isWithinWindows(candidate, root) {
	const child = candidate.toLowerCase();
	const parent = root.toLowerCase();
	return child === parent || child.startsWith(parent.endsWith("\\") ? parent : `${parent}\\`);
}

/** @param {SandboxMode} mode */
function assertConfinedMode(mode) {
	if (mode !== "read-only" && mode !== "workspace-write") throw policyError(`unsupported mode: ${String(mode)}`);
}

/** @typedef {ContainerRequestInput["mode"]} SandboxMode */

/**
 * @param {ContainerRequestInput} input
 * @param {(root: ProtectedProjectRoot) => string[]} selectDeniedPaths
 * @param {readonly string[]} readonlyRoots
 * @returns {NonNullable<ContainerRequest["filesystem"]>}
 */
function buildPosixFilesystemPolicy(input, selectDeniedPaths, readonlyRoots) {
	assertConfinedMode(input.mode);
	const workspace = normalizePosixPath("workspaceRoot", input.workspaceRoot);
	const temp = normalizePosixPath("tempRoot", input.tempRoot);
	const cwd = normalizePosixPath("workingDirectory", input.workingDirectory);
	const extras = input.extraRoots.map((value) => normalizePosixPath("extra root", value));
	if (input.backend === "bubblewrap" && input.mode === "workspace-write") {
		for (const root of [workspace, temp, ...extras]) {
			const normalized = comparablePosixRoot(root);
			if (normalized === "/") {
				throw policyError(`Bubblewrap write root must not be the filesystem root: ${root}`);
			}
			if (normalized === "/dev" || normalized === "/proc") {
				throw policyError(`Bubblewrap write root must not replace the backend-managed /dev or /proc mount: ${root}`);
			}
		}
	}
	/** @type {ProtectedProjectRoot | undefined} */
	let protectedRoot;
	if (input.protectedProjectRoot !== undefined) {
		protectedRoot = {
			lexicalPath: normalizePosixPath("protected lexical root", input.protectedProjectRoot.lexicalPath),
			canonicalPath: normalizePosixPath("protected canonical root", input.protectedProjectRoot.canonicalPath),
		};
	}
	const deniedPaths = input.mode === "workspace-write" && protectedRoot !== undefined
		? dedupePosix(selectDeniedPaths(protectedRoot))
		: [];
	const protectionTrees = protectedRoot === undefined
		? []
		: dedupePosix([protectedRoot.lexicalPath, protectedRoot.canonicalPath]);
	const readwritePaths = input.mode === "workspace-write"
		? dedupePosix([workspace, temp, ...extras]).filter(
			(candidate) => !protectionTrees.some((root) => isWithinPosix(candidate, root)),
		)
		: [];
	// cwd participates in validation just like every other policy path. It is
	// normally inside a write grant or a discovered top-level read-only root,
	// so it is not added as a separate mount.
	void cwd;
	if (input.backend === "bubblewrap" && readonlyRoots.length === 0) {
		throw policyError("bubblewrapReadonlyRoots must be a non-empty discovered host-root list");
	}
	return { readonlyPaths: dedupePosix(readonlyRoots), readwritePaths, deniedPaths };
}

/** @param {Environment} environment @param {string} required */
function environmentValue(environment, required) {
	let value;
	for (const [key, candidate] of Object.entries(environment)) {
		if (key.toUpperCase() === required) value = candidate;
	}
	return value;
}

/** @param {string} value @param {string} label */
function windowsVolumeRoot(value, label) {
	const normalized = normalizeWindowsPath(label, value);
	return path.win32.parse(normalized).root;
}

/** @param {string} value @param {string} label */
function normalizeWindowsVolumeRoot(value, label) {
	const normalized = normalizeWindowsPath(label, value);
	const root = path.win32.parse(normalized).root;
	if (normalized.toLowerCase() !== root.toLowerCase()) throw policyError(`${label} must be a volume root: ${value}`);
	return root;
}

/** @param {string} label @param {string} value */
function assertWindowsWriteRoot(label, value) {
	const root = path.win32.parse(value).root;
	if (value.toLowerCase() === root.toLowerCase()) {
		throw policyError(`${label} must not be a Windows volume or UNC share root: ${value}`);
	}
}

/**
 * @param {ContainerRequestInput} input
 * @returns {NonNullable<ContainerRequest["filesystem"]>}
 */
function buildWindowsFilesystemPolicy(input) {
	assertConfinedMode(input.mode);
	if (input.volumeRoots === undefined) {
		throw policyError("ProcessContainer requires volumeRoots from the narrow drive enumerator");
	}
	if (input.volumeRoots.length === 0) {
		throw policyError("ProcessContainer requires non-empty volumeRoots from the narrow drive enumerator");
	}
	const workspace = normalizeWindowsPath("workspaceRoot", input.workspaceRoot);
	const temp = normalizeWindowsPath("tempRoot", input.tempRoot);
	const cwd = normalizeWindowsPath("workingDirectory", input.workingDirectory);
	const extras = input.extraRoots.map((value) => normalizeWindowsPath("extra root", value));
	if (input.mode === "workspace-write") {
		assertWindowsWriteRoot("workspaceRoot", workspace);
		assertWindowsWriteRoot("tempRoot", temp);
		for (const value of extras) assertWindowsWriteRoot("extra root", value);
	}
	/** @type {ProtectedProjectRoot | undefined} */
	let protectedRoot;
	if (input.protectedProjectRoot !== undefined) {
		protectedRoot = {
			lexicalPath: normalizeWindowsPath("protected lexical root", input.protectedProjectRoot.lexicalPath),
			canonicalPath: normalizeWindowsPath("protected canonical root", input.protectedProjectRoot.canonicalPath),
		};
	}
	const protectionTrees = protectedRoot === undefined
		? []
		: dedupeWindows([protectedRoot.lexicalPath, protectedRoot.canonicalPath]);
	const deniedPaths = input.mode === "workspace-write" ? [...protectionTrees] : [];
	const readwritePaths = input.mode === "workspace-write"
		? dedupeWindows([workspace, temp, ...extras]).filter(
			(candidate) => !protectionTrees.some((root) => isWithinWindows(candidate, root)),
		)
		: [];

	const volumes = input.volumeRoots.map((value) => normalizeWindowsVolumeRoot(value, "volume root"));
	const systemDrive = environmentValue(input.environment, "SYSTEMDRIVE");
	if (typeof systemDrive !== "string" || !/^[a-z]:$/iu.test(systemDrive)) {
		throw policyError("environment is missing a valid SystemDrive");
	}
	volumes.push(windowsVolumeRoot(`${systemDrive}\\`, "SystemDrive"));
	const explicitPaths = [workspace, temp, cwd, ...extras, ...protectionTrees];
	for (const value of explicitPaths) volumes.push(windowsVolumeRoot(value, "policy path"));
	return { readonlyPaths: dedupeWindows(volumes), readwritePaths, deniedPaths };
}

/** @param {Environment} environment @returns {Environment} */
function explicitEnvironment(environment) {
	return { ...environment };
}

/** @param {Environment} environment @returns {Environment} */
function windowsEnvironment(environment) {
	/** @type {Record<"SYSTEMROOT" | "LOCALAPPDATA", string | undefined>} */
	const required = { SYSTEMROOT: undefined, LOCALAPPDATA: undefined };
	/** @type {Record<string, string | undefined>} */
	const normalized = {};
	for (const [key, value] of Object.entries(environment)) {
		const upper = key.toUpperCase();
		if (upper === "SYSTEMROOT" || upper === "LOCALAPPDATA") required[upper] = value;
		else normalized[key] = value;
	}
	for (const key of /** @type {const} */ (["SYSTEMROOT", "LOCALAPPDATA"])) {
		const value = required[key];
		if (typeof value !== "string" || value.length === 0) {
			throw policyError(`environment is missing required ${key}`);
		}
		normalized[key] = value;
	}
	return normalized;
}

/** @returns {NonNullable<ContainerRequest["network"]>} */
function allAllowNetwork() {
	return {
		egress: { default: "allow" },
		ingress: { default: "allow", hostLoopback: "allow" },
	};
}

/** @returns {NonNullable<ContainerRequest["network"]>} */
function bubblewrapNetwork() {
	return {
		egress: { default: "allow" },
		ingress: { default: "deny", hostLoopback: "deny" },
	};
}

/**
 * macOS 的系统解析器还会通过这个 AF_UNIX socket 通信。MXC 对 readonlyPaths
 * `/` 同时生成 network-outbound deny，因此只把这一个 socket 加回读写列表；
 * 它不是用户可见的写授权根，也不进入进程内 write/edit 围栏。
 */
const SEATBELT_RESOLVER_SOCKET = "/private/var/run/mDNSResponder";

/**
 * deny-default 基线只放行进程启动所需的少量 Mach 服务。IP egress allow 不包含
 * 域名解析、网络配置与 TLS 证书校验使用的系统服务；这些名称按职责保持最小集合。
 */
const SEATBELT_NETWORK_MACH_LOOKUPS = [
	"com.apple.bsd.dirhelper",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.SecurityServer",
	"com.apple.networkd",
	"com.apple.ocspd",
	"com.apple.trustd",
	"com.apple.trustd.agent",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
	"com.apple.dnssd.service",
	"com.apple.mDNSResponder",
	"com.apple.mDNSResponderHelper",
	"com.apple.mDNSResponder_Helper",
	"com.apple.mDNSResponder.dnsproxy",
	"com.apple.mDNSResponder.uds",
];

/** @returns {NonNullable<ContainerRequest["ui"]>} */
function restrictedUi() {
	return { disable: false, clipboard: "none", allowInputInjection: false };
}

/** @returns {NonNullable<ContainerRequest["containment"]>} */
function processContainerContainment() {
	return {
		type: "processcontainer",
		config: {
			capabilities: ["registryRead"],
			ui: {
				isolation: "desktop",
				desktopSystemControl: false,
				systemSettings: "none",
				ime: false,
			},
		},
	};
}

/** @returns {NonNullable<ContainerRequest["containment"]>} */
function seatbeltContainment() {
	return {
		type: "seatbelt",
		config: {
			nestedPty: true,
			keychainAccess: false,
			extraMachLookups: SEATBELT_NETWORK_MACH_LOOKUPS,
		},
	};
}

/** @type {Record<Backend, BackendDefinition>} */
const BACKEND_DEFINITIONS = {
	processcontainer: {
		commandLineStyle: "win32",
		filesystem: buildWindowsFilesystemPolicy,
		environment: windowsEnvironment,
		normalizePath: normalizeWindowsPath,
		network: allAllowNetwork,
		containment: processContainerContainment,
		ui: restrictedUi,
	},
	bubblewrap: {
		commandLineStyle: "posix",
		filesystem: (input) => {
			const roots = input.bubblewrapReadonlyRoots;
			if (!Array.isArray(roots)) {
				throw policyError("bubblewrapReadonlyRoots must be a discovered host-root list");
			}
			return buildPosixFilesystemPolicy(input, (root) => [root.canonicalPath], roots);
		},
		environment: explicitEnvironment,
		normalizePath: normalizePosixPath,
		network: bubblewrapNetwork,
		containment: () => ({ type: "bubblewrap" }),
		ui: undefined,
	},
	seatbelt: {
		commandLineStyle: "posix",
		filesystem: (input) => {
			const policy = buildPosixFilesystemPolicy(input, (root) => [root.lexicalPath], ["/"]);
			policy.readwritePaths = [...(policy.readwritePaths ?? []), SEATBELT_RESOLVER_SOCKET];
			return policy;
		},
		environment: explicitEnvironment,
		normalizePath: normalizePosixPath,
		network: allAllowNetwork,
		containment: seatbeltContainment,
		ui: restrictedUi,
	},
};

/** @param {Backend} backend */
function definitionFor(backend) {
	if (typeof backend !== "string" || !Object.hasOwn(BACKEND_DEFINITIONS, backend)) {
		throw policyError(`unsupported backend: ${String(backend)}`);
	}
	return BACKEND_DEFINITIONS[backend];
}

/**
 * Build only the SDK filesystem lists. Inputs are canonical by contract; this
 * pure layer rejects unsupported relative/parent-traversing paths and never
 * silently substitutes a backend's minimal default policy.
 * @param {ContainerRequestInput} input
 * @returns {NonNullable<ContainerRequest["filesystem"]>}
 */
export function buildFilesystemPolicy(input) {
	return definitionFor(input.backend).filesystem(input);
}

/**
 * Build a complete public MXC V1 ContainerRequest from an argv array and an
 * explicit full environment. No timeout or default-environment inheritance is
 * added; unsupported Bubblewrap UI fields are omitted.
 * @param {ContainerRequestInput} input
 * @returns {ContainerRequest}
 */
export function buildContainerRequest(input) {
	const definition = definitionFor(input.backend);
	/** @type {ContainerRequest} */
	const request = {
		command: buildCommandLine(input.command, definition.commandLineStyle),
		workingDirectory: definition.normalizePath("workingDirectory", input.workingDirectory),
		environment: definition.environment(input.environment),
		filesystem: { ...definition.filesystem(input), clearPolicyOnExit: true },
		network: definition.network(),
		containment: definition.containment(),
	};
	if (definition.ui !== undefined) request.ui = definition.ui();
	return request;
}
