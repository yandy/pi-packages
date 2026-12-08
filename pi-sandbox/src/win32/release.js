// @ts-check
/**
 * Manually release pi-sandbox's standing security-descriptor edits on an
 * authorized Windows directory. The root loses only this package's explicit
 * capability ACEs and exact ambient-delete deny, gains an explicit
 * non-inheritable Medium label, and its tree is then inspected without writes.
 *
 * Plain ESM JavaScript on purpose: this standalone entry executes in a Node
 * process loaded from node_modules, where Node refuses TypeScript stripping.
 * Relative imports keep the `.js` extension.
 * @module
 */

/**
 * One directory's release report as the entry prints it (one JSON line per directory).
 * @typedef {object} ReleaseReport
 * @property {string} path
 * @property {string} [error]
 * @property {number} [capabilityAcesRemoved]
 * @property {boolean} [denyAceRemoved]
 * @property {number} [residualLow]
 * @property {number} [residualAces]
 * @property {number} [unopenable]
 * @property {string[]} [unopenablePaths]
 * @property {string[]} [notes]
 */

/** @typedef {import("./ffi.js").Win32Api} Win32Api */

import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import * as abi from "./abi.js";
import {
	buildLabelAcl,
	hasCapabilityAce,
	hasExplicitOwnedCapabilityAce,
	isExactDenyAce,
	isOwnedCapabilityAce,
	readCurrentSecurity,
	rebuildAcl,
	withPathLock,
} from "./acl.js";
import { isEntryPoint } from "./cli.js";
import {
	allocBytes,
	allocPtrSlot,
	allocUint32,
	decodePtr,
	decodeUint16At,
	freeLocalAllocation,
	fromNtPath,
	runCleanupSteps,
	throwLastError,
	throwWin32,
	win32,
} from "./ffi.js";
import { freeSecurityDescriptor, labelLevels, openSecurityHandle, readHandleSecurity } from "./label.js";
import { canonicalSidInput, extraWriteSid, tempWriteSid, workspaceWriteSid } from "./sid.js";
import { makeWellKnownSid } from "./token.js";
import { walkTree } from "./walk.js";

export const RELEASE_SIGNATURE = "windows-acl-release";
export const NOT_A_ROOT = "not a sandbox authorization root";
export const EMPTY_DACL = "releasing would leave an empty DACL";

/** Convert an unknown thrown value to the JSON report's error string. */
/** @param {unknown} error */
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve one release target without following a root reparse point.
 * @param {string} dir - caller-supplied directory path.
 * @returns {string} the canonical native path.
 */
function locateRoot(dir) {
	let stat;
	try {
		stat = lstatSync(dir);
	} catch {
		throw new Error(`not an existing directory: ${dir}`);
	}
	// Test the link itself before isDirectory: lstat of a POSIX symlink to a
	// directory reports the link, not the target directory.
	if (stat.isSymbolicLink()) throw new Error(`is a reparse point: ${dir}`);
	if (!stat.isDirectory()) throw new Error(`not an existing directory: ${dir}`);
	return realpathSync.native(dir);
}

/**
 * Parse the three exact capability identities this package could have granted
 * for one canonical directory. ConvertStringSidToSidW allocates each native
 * SID; the caller owns and LocalFree's every pointer appended to `owned`.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - canonical directory path.
 * @param {(bigint | null)[]} owned - destination that also supports cleanup after a partial parse failure.
 */
function parseOwnedCapabilitySids(api, path, owned) {
	const canonical = canonicalSidInput(path);
	for (const sddl of [workspaceWriteSid(canonical), tempWriteSid(canonical), extraWriteSid(canonical)]) {
		const slot = allocPtrSlot();
		if (api.convertStringSidToSidW(sddl, slot) === 0) throwLastError(api, "ConvertStringSidToSidW", sddl);
		const sid = decodePtr(slot);
		if (sid === null) throwLastError(api, "ConvertStringSidToSidW", sddl);
		owned.push(sid);
	}
}

/**
 * Read the descriptor control needed to preserve DACL inheritance protection.
 * @param {Win32Api} api - the binding table.
 * @param {bigint} descriptor - security descriptor returned by the named read.
 * @param {string} path - path used in a failure report.
 * @returns {number} SECURITY_DESCRIPTOR_CONTROL bits.
 */
function readDescriptorControl(api, descriptor, path) {
	const controlSlot = allocBytes(2);
	const revisionSlot = allocUint32();
	if (api.getSecurityDescriptorControl(descriptor, controlSlot, revisionSlot) === 0) {
		throwLastError(api, "GetSecurityDescriptorControl", path);
	}
	return decodeUint16At(controlSlot, 0);
}

/**
 * Read one tree entry through a handle, always releasing its descriptor and
 * handle exactly once. On a body failure both cleanup calls are best-effort so
 * they cannot replace the error that walkTree needs to record.

 * @param {Win32Api} api
 * @param {string} path */
export function inspectEntry(api, path) {
	/** @type {bigint | null} */
	let handle = openSecurityHandle(api, path, abi.READ_CONTROL);
	/** @type {bigint | null} */
	let descriptor = null;
	let low = false;
	let capability = false;
	const free = () => freeSecurityDescriptor(api, descriptor, () => { descriptor = null; });
	const close = () => {
		if (handle === null) return;
		if (api.closeHandle(handle) === 0) throwLastError(api, "CloseHandle", path);
		handle = null;
	};
	try {
		const security = readHandleSecurity(api, handle);
		descriptor = security.descriptor;
		low = labelLevels(security.sacl).includes(abi.INTEGRITY_LOW_RID);
		capability = hasCapabilityAce(security.dacl);
	} catch (error) {
		runCleanupSteps([free, close]);
		throw error;
	}

	const cleanup = runCleanupSteps([free, close]);
	if (cleanup.failed) throw cleanup.error;
	return { low, capability };
}

/**
 * Inspect (never modify) every descendant of a released root.
 * @param {Win32Api} api - the binding table.
 * @param {string} root - canonical released root.
 * @returns {{residualLow: number, residualAces: number, unopenable: number, unopenablePaths: string[]}}
 */
export function inspectTree(api, root) {
	let residualLow = 0;
	let residualAces = 0;
	/** @param {string} path */
	const inspect = (path) => {
		const result = inspectEntry(api, path);
		if (result.low) residualLow += 1;
		if (result.capability) residualAces += 1;
	};
	const failures = [];
	try {
		inspect(root);
	} catch (error) {
		failures.push({ path: root, error });
	}
	const { failures: descendantFailures } = walkTree(root, inspect);
	failures.push(...descendantFailures);
	return {
		residualLow,
		residualAces,
		unopenable: failures.length,
		unopenablePaths: failures.slice(0, 10).map((failure) => fromNtPath(failure.path)),
	};
}

/**
 * Release one canonical path while its per-path lock is held. Owned native
 * allocations are cleared only after each LocalFree succeeds, so an outer
 * cleanup pass can retry a failed free but cannot double free a successful
 * one. As in mergeAndApply, the descriptor dies before the apply; the new DACL
 * and label die afterwards, and an apply failure wins over every cleanup failure.

 * @param {Win32Api} api
 * @param {string} path
 * @param {(bigint | null)[]} ownedSidPtrs */
function releaseLocked(api, path, ownedSidPtrs) {
	const { oldAcl, descriptor: readDescriptor } = readCurrentSecurity(api, path);
	/** @type {bigint | null} */
	let descriptor = readDescriptor;
	/** @type {bigint | null} */
	let newAcl = null;
	/** @type {bigint | null} */
	let mediumLabelAcl = null;
	let capabilityAcesRemoved = 0;
	let denyAceRemoved = false;
	/** @type {ReleaseReport} */
	let report;
	const freeDescriptor = () => freeLocalAllocation(api, descriptor, () => { descriptor = null; }, `release(${path}) descriptor`);
	const freeNewAcl = () => freeLocalAllocation(api, newAcl, () => { newAcl = null; }, `release(${path}) new ACL`);
	const freeMediumLabel = () => freeLocalAllocation(api, mediumLabelAcl, () => { mediumLabelAcl = null; }, `release(${path}) label ACL`);
	try {
		if (!hasExplicitOwnedCapabilityAce(oldAcl, ownedSidPtrs)) {
			const cleanup = runCleanupSteps([freeDescriptor]);
			if (cleanup.failed) throw cleanup.error;
			return { path, error: NOT_A_ROOT };
		}

		const worldSid = makeWellKnownSid(api, abi.WinWorldSid);
		// The early return above proved an explicit ACE is present, so `oldAcl` is a live DACL here.
		newAcl = rebuildAcl(api, oldAcl, (ace) => {
			if ((ace.flags & abi.INHERITED_ACE) !== 0) return true;
			if (isOwnedCapabilityAce(/** @type {bigint} */ (oldAcl), ace, ownedSidPtrs)) {
				capabilityAcesRemoved += 1;
				return false;
			}
			if (isExactDenyAce(/** @type {bigint} */ (oldAcl), ace, worldSid)) {
				denyAceRemoved = true;
				return false;
			}
			return true;
		});

		if (oldAcl !== null && decodeUint16At(/** @type {bigint} */ (newAcl), 4) === 0) { // rebuilt from a present DACL
			const cleanup = runCleanupSteps([freeNewAcl, freeDescriptor]);
			if (cleanup.failed) throw cleanup.error;
			return { path, error: EMPTY_DACL };
		}

		const mediumLabelSid = makeWellKnownSid(api, abi.WinMediumLabelSid);
		mediumLabelAcl = buildLabelAcl(api, mediumLabelSid, 0);
		const control = oldAcl === null ? 0 : readDescriptorControl(api, /** @type {bigint} */ (descriptor), path); // a present DACL owns a descriptor
		const descriptorCleanup = runCleanupSteps([freeDescriptor]);

		let information = abi.LABEL_SECURITY_INFORMATION;
		if (oldAcl !== null) {
			information |= abi.DACL_SECURITY_INFORMATION;
			if ((control & abi.SE_DACL_PROTECTED) !== 0) information |= abi.PROTECTED_DACL_SECURITY_INFORMATION;
		}
		const applyResult = api.setNamedSecurityInfoW(
			path,
			abi.SE_FILE_OBJECT,
			information,
			null,
			null,
			newAcl,
			mediumLabelAcl,
		);
		const applyCleanup = runCleanupSteps([freeNewAcl, freeMediumLabel]);
		if (applyResult !== abi.ERROR_SUCCESS) {
			throwWin32(api, "SetNamedSecurityInfoW", applyResult, `release(${path})`);
		}
		if (descriptorCleanup.failed) throw descriptorCleanup.error;
		if (applyCleanup.failed) throw applyCleanup.error;

		report = {
			path,
			capabilityAcesRemoved,
			denyAceRemoved,
			...inspectTree(api, path),
		};
	} catch (error) {
		runCleanupSteps([freeDescriptor, freeNewAcl, freeMediumLabel]);
		throw error;
	}

	const notes = [];
	if (report.residualLow !== 0) notes.push(`${report.residualLow} entries still carry a Low label`);
	if (report.residualAces !== 0) notes.push(`${report.residualAces} entries still carry a sandbox capability ACE`);
	if (report.unopenable !== 0) notes.push(`${report.unopenable} entries could not be inspected`);
	if (notes.length > 0) report.notes = notes;
	return report;
}

/**
 * Release one directory, converting every refusal or failure to its one-line
 * report shape. Path-validation failures retain the caller's spelling; once
 * canonicalized, later failures report the canonical path.
 * @param {Win32Api} api - the binding table.
 * @param {string} dir - directory to release.
 * @returns {ReleaseReport} the release report.
 */
export function release(api, dir) {
	let path;
	try {
		path = locateRoot(dir);
	} catch (error) {
		return { path: dir, error: errorMessage(error) };
	}
	/** @type {(bigint | null)[]} */
	const ownedSidPtrs = [];
	try {
		parseOwnedCapabilitySids(api, path, ownedSidPtrs);
		return withPathLock(api, path, () => releaseLocked(api, path, ownedSidPtrs));
	} catch (error) {
		return { path, error: errorMessage(error) };
	} finally {
		// The three ConvertStringSidToSidW allocations are process-local evidence,
		// not ACE memory. Release them after the lock and inspection have finished.
		for (let index = 0; index < ownedSidPtrs.length; index += 1) {
			try {
				freeLocalAllocation(api, ownedSidPtrs[index], () => { ownedSidPtrs[index] = null; }, "owned capability SID");
			} catch {
				// A cleanup binding failure must not replace the directory's report.
			}
		}
	}
}

/**
 * Run the standalone release CLI.
 * @param {string[]} rawArgs - absolute directory arguments.
 * @param {{api?: Win32Api, stdout?: {write: (line: string) => unknown}, stderr?: {write: (line: string) => unknown}}} [deps] - test seams.
 * @returns {Promise<number>} zero only when every directory succeeds.
 */
export async function main(rawArgs, deps = {}) {
	const stdout = deps.stdout ?? process.stdout;
	const stderr = deps.stderr ?? process.stderr;
	if (rawArgs.length === 0) {
		stderr.write("windows-acl-release: usage: <node> src/win32/release.js <absolute dir>+\n");
		return 1;
	}
	const api = deps.api ?? (await win32());
	let failed = false;
	for (const dir of rawArgs) {
		const report = isAbsolute(dir) ? release(api, dir) : { path: dir, error: `absolute path required: ${dir}` };
		stdout.write(`${JSON.stringify(report)}\n`);
		if (report.error !== undefined) failed = true;
	}
	return failed ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${RELEASE_SIGNATURE}: ${errorMessage(error)}\n`);
			process.exitCode = 1;
		},
	);
}
