// @ts-check
/**
 * Pure ProcessContainer request policy for the Windows MXC helper.
 *
 * All path operations deliberately use `node:path.win32`: this module runs in
 * the standalone Windows helper, and its unit tests inject Windows paths on
 * every host. No host ACLs are read or changed here.
 * @module
 */

import path from "node:path";
import { buildCommandLine } from "./proc.js";

const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;

/**
 * @typedef {"read-only" | "workspace-write"} SandboxMode
 * @typedef {object} FilesystemPolicyInput
 * @property {string} workspace
 * @property {string} temp
 * @property {SandboxMode} mode
 * @property {readonly string[]} [writables]
 * @property {string} [protectedRoot]
 * @property {string} [protectedRealPath]
 * @property {string} cwd
 * @property {string} [systemDrive]
 * @property {number} [logicalDrives] - GetLogicalDrives bit mask.
 * @property {(root: string) => number} [getDriveType] - GetDriveTypeW adapter.
 * @typedef {object} ContainerRequestInput
 * @property {string} command
 * @property {readonly string[]} args
 * @property {string} cwd
 * @property {Record<string, string | undefined>} environment
 * @property {{readwritePaths: string[], readonlyPaths: string[], deniedPaths: string[]}} filesystem
 */

/** Strip the extended-length prefix so path.win32 can identify a UNC share root.
 * @param {string} value
 */
function withoutExtendedPrefix(value) {
	if (/^\\\\\?\\UNC\\/iu.test(value)) return `\\\\${value.slice(8)}`;
	if (/^\\\\\?\\[a-z]:/iu.test(value)) return value.slice(4);
	return value;
}

/**
 * Return an absolute, normalized Windows path with no trailing separator except
 * at a drive/UNC root. Drive-relative (`C:foo`) and current-drive-rooted
 * (`\\foo`) spellings are not absolute container policy paths.
 * @param {string} label
 * @param {string} value
 * @returns {string}
 */
export function normalizeWindowsPath(label, value) {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${label} must be a non-empty absolute Windows path`);
	}
	let normalized = path.win32.normalize(withoutExtendedPrefix(value));
	const root = path.win32.parse(normalized).root;
	const hasVolumeRoot = /^[a-z]:\\$/iu.test(root) || /^\\\\[^\\]+\\[^\\]+\\$/u.test(root);
	if (!path.win32.isAbsolute(normalized) || !hasVolumeRoot) {
		throw new Error(`${label} must be an absolute Windows path with a drive or UNC share root: ${value}`);
	}
	while (normalized.length > root.length && /[\\/]$/u.test(normalized)) normalized = normalized.slice(0, -1);
	return normalized;
}

/** Case-insensitive map key; roots retain their trailing separator.
 * @param {string} value
 */
function pathKey(value) {
	return value.toLowerCase();
}

/** @param {string[]} values */
function dedupePaths(values) {
	/** @type {Map<string, string>} */
	const seen = new Map();
	for (const value of values) {
		const key = pathKey(value);
		if (!seen.has(key)) seen.set(key, value);
	}
	return [...seen.values()];
}

/**
 * Whether candidate equals root or names a descendant. Comparison is on
 * normalized Windows path segments, never a raw case-sensitive startsWith.
 * @param {string} candidate
 * @param {string} root
 * @returns {boolean}
 */
export function isWithinWindowsPath(candidate, root) {
	try {
		const child = pathKey(normalizeWindowsPath("candidate", candidate));
		const parent = pathKey(normalizeWindowsPath("root", root));
		return child === parent || child.startsWith(parent.endsWith("\\") ? parent : `${parent}\\`);
	} catch {
		return false;
	}
}

/** @param {string} value @param {string} label */
function volumeRoot(value, label) {
	return path.win32.parse(normalizeWindowsPath(label, value)).root;
}

/**
 * Build the three MXC filesystem lists. Explicit roots always contribute their
 * volume to readonlyPaths, including UNC/removable/remote volumes. Enumeration
 * adds only fixed/removable drives; a remote drive from GetLogicalDrives enters
 * only when an explicit path already named that volume.
 * @param {FilesystemPolicyInput} input
 * @returns {{readwritePaths: string[], readonlyPaths: string[], deniedPaths: string[]}}
 */
export function buildFilesystemPolicy(input) {
	const workspace = normalizeWindowsPath("workspace", input.workspace);
	const temp = normalizeWindowsPath("temp", input.temp);
	const cwd = normalizeWindowsPath("cwd", input.cwd);
	const writables = (input.writables ?? []).map((value) => normalizeWindowsPath("writable root", value));
	if (input.mode !== "read-only" && input.mode !== "workspace-write") {
		throw new Error(`unknown mode: ${String(input.mode)}`);
	}
	if (input.protectedRealPath !== undefined && input.protectedRoot === undefined) {
		throw new Error("protected realpath requires a lexical protected root");
	}

	const deniedPaths = input.mode === "workspace-write" && input.protectedRoot !== undefined
		? dedupePaths([
			normalizeWindowsPath("protected root", input.protectedRoot),
			...(input.protectedRealPath === undefined
				? []
				: [normalizeWindowsPath("protected realpath", input.protectedRealPath)]),
		])
		: [];
	const readwritePaths = input.mode === "workspace-write"
		? dedupePaths([workspace, temp, ...writables]).filter(
			(candidate) => !deniedPaths.some((denied) => isWithinWindowsPath(candidate, denied)),
		)
		: [];

	const explicitPaths = [workspace, temp, cwd, ...writables];
	if (input.protectedRoot !== undefined) {
		explicitPaths.push(normalizeWindowsPath("protected root", input.protectedRoot));
		if (input.protectedRealPath !== undefined) {
			explicitPaths.push(normalizeWindowsPath("protected realpath", input.protectedRealPath));
		}
	}
	const explicitRoots = dedupePaths(explicitPaths.map((value) => volumeRoot(value, "policy path")));
	const explicitRootKeys = new Set(explicitRoots.map(pathKey));
	/** @type {string[]} */
	const volumeRoots = [];
	/** @param {string} root */
	const addVolume = (root) => {
		if (!volumeRoots.some((value) => pathKey(value) === pathKey(root))) volumeRoots.push(root);
	};

	if (input.systemDrive !== undefined) {
		const drive = /^[a-z]:$/iu.test(input.systemDrive) ? `${input.systemDrive}\\` : input.systemDrive;
		volumeRoots.push(volumeRoot(drive, "SystemDrive"));
	}
	if (input.logicalDrives !== undefined) {
		if (!Number.isInteger(input.logicalDrives) || input.logicalDrives < 0) {
			throw new Error("GetLogicalDrives returned an invalid bit mask");
		}
		if (input.getDriveType === undefined) throw new Error("GetDriveTypeW adapter is required with a drive mask");
		for (let bit = 0; bit < 26; bit += 1) {
			if ((input.logicalDrives & (1 << bit)) === 0) continue;
			const root = `${String.fromCharCode(65 + bit)}:\\`;
			// Explicit roots are included regardless of drive type and need no
			// GetDriveTypeW call (notably for slow network/removable paths).
			if (explicitRootKeys.has(pathKey(root))) {
				addVolume(root);
				continue;
			}
			const type = input.getDriveType(root);
			if (type === DRIVE_FIXED || type === DRIVE_REMOVABLE) addVolume(root);
		}
	}
	for (const root of explicitRoots) addVolume(root);

	return { readwritePaths, readonlyPaths: dedupePaths(volumeRoots), deniedPaths };
}

/**
 * Build the public V1 ContainerRequest as a plain structured object. The full
 * helper environment is explicit, so SYSTEMROOT and LOCALAPPDATA are mandatory
 * and emitted exactly once under canonical casing.
 * @param {ContainerRequestInput} input
 */
export function buildContainerRequest(input) {
	const required = /** @type {Record<"SYSTEMROOT" | "LOCALAPPDATA", string | undefined>} */ ({
		SYSTEMROOT: undefined,
		LOCALAPPDATA: undefined,
	});
	/** @type {Record<string, string | undefined>} */
	const environment = {};
	for (const [key, value] of Object.entries(input.environment)) {
		const upper = key.toUpperCase();
		if (upper === "SYSTEMROOT" || upper === "LOCALAPPDATA") {
			required[upper] = value;
		} else {
			environment[key] = value;
		}
	}
	for (const key of /** @type {const} */ (["SYSTEMROOT", "LOCALAPPDATA"])) {
		const value = required[key];
		if (typeof value !== "string" || value.length === 0) {
			throw new Error(`environment is missing required ${key}`);
		}
		environment[key] = value;
	}
	if (input.command.length === 0) throw new Error("container command must not be empty");
	return {
		command: buildCommandLine(input.command, input.args),
		workingDirectory: normalizeWindowsPath("cwd", input.cwd),
		environment,
		filesystem: { ...input.filesystem, clearPolicyOnExit: true },
		network: {
			egress: { default: "allow" },
			ingress: { default: "allow", hostLoopback: "allow" },
		},
		ui: { disable: false, clipboard: "none", allowInputInjection: false },
		containment: {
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
		},
	};
}
