// @ts-check
/**
 * Handle-based security descriptor access and the multi-hard-link image
 * exemption for the Windows ACL sandbox backend.
 *
 * A running process takes its integrity level from the image file, and a hard
 * link is the same file object. Granting a workspace therefore lowers every
 * executable reachable from it — including copies that package-manager stores
 * share with the rest of the machine, which would then run at Low OUTSIDE the
 * sandbox. The grant therefore runs this exemption immediately before and
 * after propagation: before it, every multi-hard-link image under the root
 * receives an EXPLICIT, non-inheritable Medium label that survives the
 * inheritable Low one; after it, a repair pass covers links created during
 * propagation. A failed pass is marked for retry by the next confined command.
 *
 * The exemption is best effort: a candidate that cannot be opened, and a
 * directory that cannot be listed, are collected in the report instead of
 * aborting the grant, and never change the run's exit code.
 *
 * Everything here is handle-based (`\\?\` paths + Get/SetSecurityInfo), so the
 * walk reaches paths beyond MAX_PATH, where the path-based security APIs stop.
 *
 * Plain ESM JavaScript on purpose: the runner entry executes in a standalone
 * node process and Node refuses TypeScript type-stripping inside node_modules,
 * where the published extension lives. Relative imports here must keep the
 * `.js` extension.
 * @module
 */

/** @typedef {import("./ffi.js").Win32Api} Win32Api */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";

import { buildLabelAcl, lockFilePath, readAces } from "./acl.js";
import * as abi from "./abi.js";
import {
	allocPtrSlot,
	decodePtr,
	decodeSidAt,
	freeLocalAllocation,
	fromNtPath,
	isInvalidHandle,
	runCleanupSteps,
	throwLastError,
	throwWin32,
	toNtPath,
} from "./ffi.js";
import { walkTree } from "./walk.js";

/**
 * Extensions a Windows loader accepts for a process image. DLLs and scripts
 * are not images: they never set a process's integrity level on their own.
 */
export const IMAGE_EXTENSIONS = new Set([".exe", ".com", ".scr", ".pif"]);

/** Extended-length path prefix, as it appears in a message. */
const NT_PATH_PREFIX = "\\\\?\\";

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
 * `inheritance` (0 = this object only, the image exemption), set, and freed.
 * Both win32 calls are checked; a failed apply is reported before a failed
 * release, so the reason the label is missing is never hidden by cleanup.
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

/**
 * Give every multi-hard-link image below `root` an explicit, non-inheritable
 * Medium label, so the grant that follows cannot lower it (and, through the
 * shared file object, the store-side copy). The runner invokes it immediately
 * before and after the grant's inheritable Low label is applied, inside the
 * grant's per-path lock; the second pass repairs links created during propagation.
 *
 * An image that already carries an EXPLICIT label at or above Medium is left
 * alone (never downgraded); an inherited label, an explicit Low, or no label
 * at all is replaced by the explicit Medium. Best effort: failures are
 * collected and the walk continues, so one locked candidate cannot block the
 * grant or the other candidates.
 * @param {Win32Api} api - the binding table.
 * @param {string} root - the root about to be granted.
 * @param {bigint} mediumLabelSidPtr - the Medium integrity SID to write.
 * @returns {{exempted: number, failures: Array<{path: string, error: unknown}>}}
 *   how many images are exempt after the walk, and what could not be handled.
 */
export function exemptMultiLinkImages(api, root, mediumLabelSidPtr) {
	let exempted = 0;
	const { failures } = walkTree(root, (path, entry) => {
		if (!entry.isFile() || !IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) return;
		if (statSync(path).nlink <= 1) return; // the store shares only multi-link images
		const handle = openSecurityHandle(api, path, abi.READ_CONTROL | abi.WRITE_OWNER);
		/** @type {bigint | null} */
		let descriptor = null;
		const free = () => freeSecurityDescriptor(api, descriptor, () => { descriptor = null; });
		/** @type {bigint | null} */
		let openHandle = handle;
		const close = () => {
			if (openHandle === null) return;
			if (api.closeHandle(openHandle) === 0) throwLastError(api, "CloseHandle", path);
			openHandle = null;
		};
		try {
			const security = readHandleSecurity(api, handle);
			descriptor = security.descriptor;
			if (!labelLevels(security.sacl, true).some((rid) => rid >= abi.INTEGRITY_MEDIUM_RID)) {
				writeLabel(api, handle, mediumLabelSidPtr, 0);
			}
			exempted += 1;
		} catch (error) {
			// Cleanup must not mask what the body reported: release and close
			// both run, then the original error is rethrown for walkTree.
			runCleanupSteps([free, close]);
			throw error;
		}
		// Free the descriptor before closing the handle. Both steps run even if
		// one throws; with no body error in flight, report the FIRST cleanup error.
		const cleanup = runCleanupSteps([free, close]);
		if (cleanup.failed) throw cleanup.error;
	});
	return { exempted, failures };
}

/**
 * Spell a handle-spelled path for a message. {@link fromNtPath} strips the
 * extended-length prefix on win32 only, while the unit tests exercise this
 * line on every host, so a prefix that survives is stripped here as well.
 * @param {string} path - path spelled for the handle APIs.
 * @returns {string} the user's spelling.
 */
function plainPath(path) {
	const plain = fromNtPath(path);
	return plain.startsWith(NT_PATH_PREFIX) ? plain.slice(NT_PATH_PREFIX.length) : plain;
}

/**
 * The single non-fatal stderr line after an exemption walk: how many images
 * are exempt, and the first path that could not be handled.
 * @param {{exempted: number, failures: Array<{path: string, error: unknown}>}} report
 *   - the {@link exemptMultiLinkImages} report.
 * @returns {string} the line for the runner to write to stderr (without newline).
 */
export function formatExemptionLine(report) {
	const first = report.failures[0];
	const firstPath = first === undefined ? "" : plainPath(first.path);
	return `windows-acl-label: exempted ${report.exempted} multi-link image(s); ${report.failures.length} not exempted, first: ${firstPath}`;
}

/**
 * Per-root pending marker for an exemption pass that left failures. It shares
 * the grant lock's path digest and GetTempPathW directory, but not its suffix.
 * @param {Win32Api} api - the binding table.
 * @param {string} root - granted root.
 * @returns {string} the marker path.
 */
export function exemptionMarkerPath(api, root) {
	return lockFilePath(api, root).replace(/\.lock$/u, ".exempt");
}

/**
 * Read a pending marker. Missing, unreadable, or otherwise unavailable marker
 * state all mean "no usable marker" and never escape into a grant hook.
 * @param {Win32Api} api - the binding table.
 * @param {string} root - granted root.
 * @returns {string|null} marker contents, or null when none can be read.
 */
export function readExemptionMarker(api, root) {
	try {
		return readFileSync(exemptionMarkerPath(api, root), "utf8");
	} catch {
		return null;
	}
}

/**
 * Record one failed path per line as UTF-8. The lock directory normally already
 * exists; creating it here also makes the helper safe on its own. Best effort:
 * marker I/O never changes the confined command's exit status.
 * @param {Win32Api} api - the binding table.
 * @param {string} root - granted root.
 * @param {{failures: Array<{path: string, error: unknown}>}} report - failed exemption walk.
 */
export function writeExemptionMarker(api, root, report) {
	try {
		const marker = exemptionMarkerPath(api, root);
		mkdirSync(dirname(marker), { recursive: true });
		const content = report.failures.map((failure) => plainPath(failure.path)).join("\n");
		writeFileSync(marker, content === "" ? "" : `${content}\n`, "utf8");
	} catch {
		// Marker persistence is advisory; the stderr line remains the diagnostic.
	}
}

/** Clear a pending marker after a clean pass, ignoring every filesystem error.
 * @param {Win32Api} api
 * @param {string} root */
export function clearExemptionMarker(api, root) {
	try {
		rmSync(exemptionMarkerPath(api, root), { force: true });
	} catch {
		// A stale marker only causes a later retry; it must not fail this command.
	}
}
