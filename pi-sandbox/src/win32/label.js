// @ts-check
/**
 * Handle-based security descriptor access for manual release and integrity
 * label inspection. These primitives remain necessary for historical Low-label
 * detection and cleanup even though new grants no longer write Low labels or
 * traverse multi-hard-link images.
 *
 * Everything here is handle-based (`\\?\` paths + Get/SetSecurityInfo), so the
 * walk performed by release reaches paths beyond MAX_PATH, where path-based
 * security APIs stop.
 *
 * Plain ESM JavaScript on purpose: the runner entry executes in a standalone
 * node process and Node refuses TypeScript type-stripping inside node_modules,
 * where the published extension lives. Relative imports here must keep the
 * `.js` extension.
 * @module
 */

/** @typedef {import("./ffi.js").Win32Api} Win32Api */

import { buildLabelAcl, readAces } from "./acl.js";
import * as abi from "./abi.js";
import {
	allocPtrSlot,
	decodePtr,
	decodeSidAt,
	freeLocalAllocation,
	isInvalidHandle,
	runCleanupSteps,
	throwLastError,
	throwWin32,
	toNtPath,
} from "./ffi.js";

/**
 * Open a filesystem object for security work through CreateFileW, the only
 * open that reaches extended-length paths. The handle does NOT follow a
 * reparse point (`OPEN_REPARSE_POINT`), so a label is written to the entry
 * itself and never to whatever it points at.
 *
 * `path` must be an absolute, backslash-separated Windows path, as produced by
 * `realpathSync.native` or `path.join`: {@link toNtPath} only adds the `\\?\`
 * prefix, it does not normalize forward slashes.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - absolute Windows path, spelled with backslashes.
 * @param {number} access - the access rights the caller needs (READ_CONTROL to
 *   read the security descriptor, WRITE_OWNER to write the label).
 * @returns {bigint} an open handle; the caller closes it.
 */
export function openSecurityHandle(api, path, access) {
	const handle = api.createFileW(
		toNtPath(path),
		access,
		abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE | abi.FILE_SHARE_DELETE,
		null,
		abi.OPEN_EXISTING,
		abi.FILE_FLAG_BACKUP_SEMANTICS | abi.FILE_FLAG_OPEN_REPARSE_POINT,
		null,
	);
	if (isInvalidHandle(handle)) throwLastError(api, "CreateFileW", path);
	return handle;
}

/**
 * Read a handle's DACL and mandatory label via GetSecurityInfo.
 * Allocation contract: both ACL pointers sit INSIDE the descriptor allocation
 * — only the descriptor may be passed to LocalFree, and not before the ACLs
 * have been read. Freeing an ACL pointer itself corrupts the heap.
 * @param {Win32Api} api - the binding table.
 * @param {bigint} handle - open handle on the object.
 * @returns {{dacl: bigint|null, sacl: bigint|null, descriptor: bigint|null}}
 *   the current explicit DACL and label ACL (null when the object carries
 *   none) plus their owning descriptor.
 */
export function readHandleSecurity(api, handle) {
	const daclSlot = allocPtrSlot();
	const saclSlot = allocPtrSlot();
	const descriptorSlot = allocPtrSlot();
	const readResult = api.getSecurityInfo(
		handle,
		abi.SE_FILE_OBJECT,
		abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION,
		null,
		null,
		daclSlot,
		saclSlot,
		descriptorSlot,
	);
	if (readResult !== abi.ERROR_SUCCESS) throwWin32(api, "GetSecurityInfo", readResult, `handle ${handle}`);
	return { dacl: decodePtr(daclSlot), sacl: decodePtr(saclSlot), descriptor: decodePtr(descriptorSlot) };
}

/**
 * Release a security descriptor returned by {@link readHandleSecurity}. A null
 * descriptor owns nothing and is not freed.
 * @param {Win32Api} api - the binding table.
 * @param {bigint|null} descriptor - the descriptor allocation to release.
 * @param {() => void} [clear] - clears the caller's owning variable after a successful free.
 */
export function freeSecurityDescriptor(api, descriptor, clear = () => {}) {
	freeLocalAllocation(api, descriptor, clear, "security descriptor");
}

/**
 * Write one mandatory label ACE to the object `handle` names, via the
 * handle-based SetSecurityInfo. The ACL is built from `labelSidPtr` with
 * `inheritance` (0 = this object only), set, and freed. Both Win32 calls are
 * checked; a failed apply is reported before a failed release, so the reason
 * the label is missing is never hidden by cleanup.
 * @param {Win32Api} api - the binding table.
 * @param {bigint} handle - open handle carrying WRITE_OWNER.
 * @param {bigint} labelSidPtr - the integrity SID the label names.
 * @param {number} inheritance - the label ACE inheritance flags (0 for a single object).
 */
export function writeLabel(api, handle, labelSidPtr, inheritance) {
	/** @type {bigint | null} */
	let labelAcl = buildLabelAcl(api, labelSidPtr, inheritance);
	const free = () => freeLocalAllocation(api, labelAcl, () => { labelAcl = null; }, "label ACL");
	let applyResult;
	try {
		applyResult = api.setSecurityInfo(
			handle,
			abi.SE_FILE_OBJECT,
			abi.LABEL_SECURITY_INFORMATION,
			null,
			null,
			null,
			labelAcl,
		);
	} catch (error) {
		runCleanupSteps([free]);
		throw error;
	}
	const cleanup = runCleanupSteps([free]);
	if (applyResult !== abi.ERROR_SUCCESS) throwWin32(api, "SetSecurityInfo", applyResult, `handle ${handle}`);
	if (cleanup.failed) throw cleanup.error;
}

/**
 * The integrity RIDs an ACL's mandatory labels name (`S-1-16-<RID>`), in ACE
 * order. Only ACEs of the mandatory-label type whose SID carries the label
 * authority and exactly one sub-authority count; anything else is not an
 * integrity level. With `explicitOnly`, inherited ACEs are skipped, so a label
 * that only arrived by inheritance does not read as an explicit one.
 * @param {bigint | Buffer | null} sacl - the label ACL pointer (null reads as empty).
 * @param {boolean} [explicitOnly] - ignore ACEs carrying `INHERITED_ACE`.
 * @returns {number[]} the integrity RIDs present.
 */
export function labelLevels(sacl, explicitOnly = false) {
	const levels = [];
	for (const ace of readAces(sacl)) {
		if (ace.type !== abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE) continue;
		if (explicitOnly && (ace.flags & abi.INHERITED_ACE) !== 0) continue;
		const sid = decodeSidAt(/** @type {bigint | Buffer} */ (sacl), ace.sidOffset); // readAces yields no records for a missing ACL
		if (sid.authority !== BigInt(abi.MANDATORY_LABEL_AUTHORITY) || sid.subAuthorities.length !== 1) continue;
		levels.push(sid.subAuthorities[0]);
	}
	return levels;
}
