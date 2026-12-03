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

import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import * as abi from "./abi.js";
import {
	buildLabelAcl,
	hasCapabilityAce,
	hasExplicitCapabilityAce,
	isExactDenyAce,
	readCurrentSecurity,
	rebuildAcl,
	withPathLock,
} from "./acl.js";
import { isEntryPoint } from "./cli.js";
import {
	allocBytes,
	allocUint32,
	decodeSidAt,
	decodeUint16At,
	fromNtPath,
	isNullPtr,
	throwLastError,
	throwWin32,
	win32,
} from "./ffi.js";
import { freeSecurityDescriptor, labelLevels, openSecurityHandle, readHandleSecurity } from "./label.js";
import { isCapabilitySidShape } from "./sid.js";
import { makeWellKnownSid } from "./token.js";
import { walkTree } from "./walk.js";

export const RELEASE_SIGNATURE = "windows-acl-release";
export const NOT_A_ROOT = "not a sandbox authorization root";
export const EMPTY_DACL = "releasing would leave an empty DACL";

/** Convert an unknown thrown value to the JSON report's error string. */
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
 * Read the descriptor control needed to preserve DACL inheritance protection.
 * @param {object} api - the binding table.
 * @param {bigint|null} descriptor - security descriptor returned by the named read.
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
 * Whether an ACE names one of this package's capability SID shapes. Garbage
 * in an inline SID is not package evidence and must not abort the rebuild.
 */
function isPackageCapabilityAce(acl, ace) {
	if (ace.type !== abi.ACCESS_ALLOWED_ACE_TYPE && ace.type !== abi.ACCESS_DENIED_ACE_TYPE) return false;
	try {
		return isCapabilitySidShape(decodeSidAt(acl, ace.sidOffset));
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}

/**
 * Read one tree entry through a handle, always releasing its descriptor and
 * handle exactly once. On a body failure both cleanup calls are best-effort so
 * they cannot replace the error that walkTree needs to record.
 */
function inspectEntry(api, path) {
	const handle = openSecurityHandle(api, path, abi.READ_CONTROL);
	let descriptor = null;
	let low = false;
	let capability = false;
	try {
		const security = readHandleSecurity(api, handle);
		descriptor = security.descriptor;
		low = labelLevels(security.sacl).includes(abi.INTEGRITY_LOW_RID);
		capability = hasCapabilityAce(security.dacl);
	} catch (error) {
		if (descriptor !== null) api.localFree(descriptor);
		api.closeHandle(handle);
		throw error;
	}

	let releaseError = null;
	try {
		freeSecurityDescriptor(api, descriptor);
	} catch (error) {
		releaseError = error;
	}
	const closeCode = api.closeHandle(handle) === 0 ? api.getLastError() : 0;
	if (releaseError !== null) throw releaseError;
	if (closeCode !== 0) throwWin32(api, "CloseHandle", closeCode, path);
	return { low, capability };
}

/**
 * Inspect (never modify) every descendant of a released root.
 * @param {object} api - the binding table.
 * @param {string} root - canonical released root.
 * @returns {{residualLow: number, residualAces: number, unopenable: number, unopenablePaths: string[]}}
 */
export function inspectTree(api, root) {
	let residualLow = 0;
	let residualAces = 0;
	const { failures } = walkTree(root, (path) => {
		const result = inspectEntry(api, path);
		if (result.low) residualLow += 1;
		if (result.capability) residualAces += 1;
	});
	return {
		residualLow,
		residualAces,
		unopenable: failures.length,
		unopenablePaths: failures.slice(0, 10).map((failure) => fromNtPath(failure.path)),
	};
}

/**
 * Release one canonical path while its per-path lock is held. Owned native
 * allocations are nulled as each LocalFree is issued, so an error can never
 * cause a second free. As in mergeAndApply, the descriptor dies before the
 * apply; the new DACL and label die afterwards, and an apply failure wins over
 * every cleanup failure.
 */
function releaseLocked(api, path) {
	const { oldAcl, labelAcl: oldLabelAcl, descriptor: readDescriptor } = readCurrentSecurity(api, path);
	let descriptor = readDescriptor;
	let newAcl = null;
	let mediumLabelAcl = null;
	let capabilityAcesRemoved = 0;
	let denyAceRemoved = false;
	let report;
	try {
		if (!hasExplicitCapabilityAce(oldAcl) && !labelLevels(oldLabelAcl, true).includes(abi.INTEGRITY_LOW_RID)) {
			if (descriptor !== null) {
				const freedDescriptor = api.localFree(descriptor);
				descriptor = null;
				if (!isNullPtr(freedDescriptor)) throwLastError(api, "LocalFree", `release(${path}) descriptor`);
			}
			return { path, error: NOT_A_ROOT };
		}

		const worldSid = makeWellKnownSid(api, abi.WinWorldSid);
		newAcl = rebuildAcl(api, oldAcl, (ace) => {
			if ((ace.flags & abi.INHERITED_ACE) !== 0) return true;
			if (isPackageCapabilityAce(oldAcl, ace)) {
				capabilityAcesRemoved += 1;
				return false;
			}
			if (isExactDenyAce(oldAcl, ace, worldSid)) {
				denyAceRemoved = true;
				return false;
			}
			return true;
		});

		if (oldAcl !== null && decodeUint16At(newAcl, 4) === 0) {
			const freedNew = api.localFree(newAcl);
			newAcl = null;
			const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
			descriptor = null;
			if (!isNullPtr(freedNew)) throwLastError(api, "LocalFree", `release(${path}) new ACL`);
			if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) {
				throwLastError(api, "LocalFree", `release(${path}) descriptor`);
			}
			return { path, error: EMPTY_DACL };
		}

		const mediumLabelSid = makeWellKnownSid(api, abi.WinMediumLabelSid);
		mediumLabelAcl = buildLabelAcl(api, mediumLabelSid, 0);
		const control = oldAcl === null ? 0 : readDescriptorControl(api, descriptor, path);
		const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
		descriptor = null;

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
		const freedNew = newAcl !== null ? api.localFree(newAcl) : null;
		newAcl = null;
		const freedLabel = api.localFree(mediumLabelAcl);
		mediumLabelAcl = null;
		if (applyResult !== abi.ERROR_SUCCESS) {
			throwWin32(api, "SetNamedSecurityInfoW", applyResult, `release(${path})`);
		}
		if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) {
			throwLastError(api, "LocalFree", `release(${path}) descriptor`);
		}
		if (freedNew !== null && !isNullPtr(freedNew)) throwLastError(api, "LocalFree", `release(${path}) new ACL`);
		if (!isNullPtr(freedLabel)) throwLastError(api, "LocalFree", `release(${path}) label ACL`);

		report = {
			path,
			capabilityAcesRemoved,
			denyAceRemoved,
			...inspectTree(api, path),
		};
	} catch (error) {
		if (descriptor !== null) api.localFree(descriptor);
		if (newAcl !== null) api.localFree(newAcl);
		if (mediumLabelAcl !== null) api.localFree(mediumLabelAcl);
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
 * @param {object} api - the binding table.
 * @param {string} dir - directory to release.
 * @returns {{path: string, error?: string}|object} the release report.
 */
export function release(api, dir) {
	let path;
	try {
		path = locateRoot(dir);
	} catch (error) {
		return { path: dir, error: errorMessage(error) };
	}
	try {
		return withPathLock(api, path, () => releaseLocked(api, path));
	} catch (error) {
		return { path, error: errorMessage(error) };
	}
}

/**
 * Run the standalone release CLI.
 * @param {string[]} rawArgs - absolute directory arguments.
 * @param {{api?: object, stdout?: {write: (line: string) => unknown}, stderr?: {write: (line: string) => unknown}}} [deps] - test seams.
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
