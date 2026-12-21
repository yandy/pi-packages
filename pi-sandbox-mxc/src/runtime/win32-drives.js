// @ts-check

import koffi from "koffi";

const DRIVE_UNKNOWN = 0;
const DRIVE_NO_ROOT_DIR = 1;
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const DRIVE_REMOTE = 4;
const DRIVE_CDROM = 5;
const DRIVE_RAMDISK = 6;
const MAX_LOGICAL_DRIVE_MASK = 0x3ffffff;

/**
 * @typedef {object} DriveBindings
 * @property {() => number} getLogicalDrives
 * @property {(root: string) => number} getDriveType
 */

/** Load only the two logical-volume functions required by request policy. */
function loadDriveBindings() {
	const kernel32 = koffi.load("kernel32.dll");
	return {
		getLogicalDrives: /** @type {() => number} */ (kernel32.func("GetLogicalDrives", "uint32", [])),
		getDriveType: /** @type {(root: string) => number} */ (
			kernel32.func("GetDriveTypeW", "uint32", ["str16"])
		),
	};
}

/**
 * @param {Readonly<Record<string, string | undefined>>} environment
 * @returns {string}
 */
function requiredSystemDrive(environment) {
	let value;
	for (const [key, candidate] of Object.entries(environment)) {
		if (key.toUpperCase() === "SYSTEMDRIVE") value = candidate;
	}
	if (typeof value !== "string" || !/^[a-z]:$/iu.test(value)) {
		throw new Error("sandbox-mxc startup policy: environment is missing a valid SystemDrive");
	}
	return `${value.charAt(0).toUpperCase()}:\\`;
}

/**
 * Enumerate read-only volume roots without inspecting or changing security
 * descriptors. SystemDrive is retained independently of its drive type; other
 * mapped drives are included only when fixed or removable. Explicit UNC/remote
 * policy paths are added by the pure request builder, not by native discovery.
 *
 * @param {Readonly<Record<string, string | undefined>>} environment
 * @param {DriveBindings} [bindings] Test/platform adapter; native bindings load lazily when omitted.
 * @returns {string[]}
 */
export function listReadonlyVolumeRoots(environment, bindings) {
	const systemRoot = requiredSystemDrive(environment);
	const active = bindings ?? loadDriveBindings();
	const mask = active.getLogicalDrives();
	if (!Number.isInteger(mask) || mask <= 0 || mask > MAX_LOGICAL_DRIVE_MASK) {
		throw new Error("sandbox-mxc startup policy: GetLogicalDrives returned a failure or invalid drive mask");
	}

	/** @type {string[]} */
	const roots = [systemRoot];
	const rootKeys = new Set([systemRoot.toLowerCase()]);
	for (let bit = 0; bit < 26; bit += 1) {
		if ((mask & (1 << bit)) === 0) continue;
		const root = `${String.fromCharCode(65 + bit)}:\\`;
		const key = root.toLowerCase();
		if (rootKeys.has(key)) continue;
		const type = active.getDriveType(root);
		if (type === DRIVE_FIXED || type === DRIVE_REMOVABLE) {
			roots.push(root);
			rootKeys.add(key);
			continue;
		}
		if (type === DRIVE_REMOTE || type === DRIVE_CDROM || type === DRIVE_RAMDISK) continue;
		const detail = type === DRIVE_UNKNOWN
			? "DRIVE_UNKNOWN (0)"
			: type === DRIVE_NO_ROOT_DIR
				? "DRIVE_NO_ROOT_DIR (1)"
				: `unrecognized drive type (${String(type)})`;
		throw new Error(`sandbox-mxc startup policy: GetDriveTypeW could not classify ${root}: ${detail}`);
	}
	return roots;
}
