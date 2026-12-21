// @ts-check
/**
 * ACL editing primitives: grant a capability SID on a directory via
 * SetEntriesInAclW + SetNamedSecurityInfoW (the same calls the POC uses, with
 * the failure handling the POC lacks). Every API call is checked and every
 * failure is reported with the API name, the exact Win32 code, the formatted
 * system text, and the affected path.
 *
 * Each new grant adds only the path capability-SID allow ACE. When a root
 * still carries this package's previous Everyone FILE_DELETE_CHILD deny or
 * inheritable Low label, the same locked read-merge-write migrates that exact
 * legacy state: the explicit deny leaves and an owned root receives a
 * non-inheritable Medium label that clears inherited Low labels. Foreign Low
 * labels and near-miss ACEs are not ownership evidence and stay untouched.
 *
 * Concurrency: grants are read-merge-write against the directory's CURRENT
 * DACL, and the whole get-merge-set sequence runs under a per-path exclusive
 * LockFileEx lock (see {@link withPathLock}) so concurrent sandbox instances
 * cannot clobber each other's ACEs.
 *
 * Grants never revoke automatically: the capability ACEs are standing for the
 * confinement session's later commands. The separate manual release entry
 * reuses these byte primitives; the reference's automatic revoke path
 * (revokeWrite, the foreign-grant probe, and its label clear/keep decision) is
 * deliberately not ported.
 *
 * Plain ESM JavaScript on purpose: the runner entry executes in a standalone
 * node process and Node refuses TypeScript type-stripping inside node_modules,
 * where the published extension lives. Relative imports here must keep the
 * `.js` extension.
 *
 * Ported from deepseek-harness (MIT)
 * `packages/sandbox/sandbox-windows-acl/src/acl.ts`.
 * @module
 */

/** @typedef {import("./ffi.js").Win32Api} Win32Api */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import {
	allocBytes,
	allocOverlapped,
	allocPtrSlot,
	allocUint32,
	decodeBytes,
	decodePtr,
	decodeSidAt,
	decodeUint8At,
	decodeUint16At,
	decodeUint32At,
	encodeBytes,
	encodeUint32,
	getTempPath,
	isInvalidHandle,
	isNullPtr,
	ptrAddress,
	sameSidAt,
	throwLastError,
	throwWin32,
} from "./ffi.js";
import * as abi from "./abi.js";
import { isCapabilitySidShape } from "./sid.js";

/** Bytes an ACE spends before its inline SID: ACE_HEADER plus the access mask. */
const ACE_SID_OFFSET = 8;

/** Smallest sound AceSize: the fixed fields above plus an empty eight-byte SID. */
const MIN_ACE_SIZE = ACE_SID_OFFSET + 8;

/** Upper bound on a plausible AclSize; anything larger is a corrupt header. */
const MAX_ACL_SIZE = 1_048_576;

/**
 * Pack one EXPLICIT_ACCESS_W (48 bytes, layout verified by abi-probe.cpp):
 * perms@0, mode@4, inheritance@8, Trustee@16 { pMultipleTrustee@16,
 * MultipleTrusteeOperation@24, TrusteeForm@28, TrusteeType@32, ptstrName@40 }.
 * `permissions` is the access mask. `inheritance` defaults to children of
 * both kinds. Legacy migration and its fixtures use the narrower container
 * inheritance of the old ambient-delete deny.
 *
 * The trustee SID is written at the ABSOLUTE position inside EXPLICIT_ACCESS_W:
 * `TRUSTEE_W_OFFSET + TRUSTEE_W_PTSTRNAME_OFFSET` (16 + 24 = 40).
 * @param {bigint} sidPtr - the trustee SID the entry names.
 * @param {number} mode - the access mode (GRANT_ACCESS or DENY_ACCESS).
 * @param {number} permissions - the access mask to grant or deny.
 * @param {number} [inheritance] - the ACE inheritance flags.
 * @returns {Buffer} the packed entry buffer.
 */
export function buildExplicitAccess(sidPtr, mode, permissions, inheritance = abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) {
	const entry = Buffer.alloc(abi.EXPLICIT_ACCESS_W_SIZE);
	entry.writeUInt32LE(permissions, 0); // grfAccessPermissions
	entry.writeUInt32LE(mode, 4); // grfAccessMode
	entry.writeUInt32LE(inheritance, 8); // grfInheritance
	entry.writeUInt32LE(abi.NO_MULTIPLE_TRUSTEE, 24); // Trustee.MultipleTrusteeOperation
	entry.writeUInt32LE(abi.TRUSTEE_IS_SID, 28); // Trustee.TrusteeForm
	entry.writeUInt32LE(abi.TRUSTEE_IS_UNKNOWN, 32); // Trustee.TrusteeType
	// Trustee.ptstrName = the capability SID, at the ABSOLUTE position inside
	// EXPLICIT_ACCESS_W (TRUSTEE_W_OFFSET + TRUSTEE_W_PTSTRNAME_OFFSET).
	entry.writeBigUInt64LE(ptrAddress(sidPtr), abi.TRUSTEE_W_OFFSET + abi.TRUSTEE_W_PTSTRNAME_OFFSET);
	return entry;
}

/**
 * One lock file per protected path: `<GetTempPathW()>\dsh-acl-locks\<first 16
 * hex of sha256(lowercased path)>.lock`. The lock root derives from
 * GetTempPathW (never from runner argv or a home-directory env var), and the
 * lowercasing maps Windows's case-insensitive path spellings onto one lock.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the protected directory (absolute).
 * @returns {string} the lock file path for that directory.
 */
export function lockFilePath(api, path) {
	const digest = createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 16);
	return join(getTempPath(api), "dsh-acl-locks", `${digest}.lock`);
}

/**
 * Run `action` holding the per-path exclusive lock: CreateFileW
 * (OPEN_ALWAYS, shared read/write but NOT delete — a deletable lock file
 * could be removed and recreated under the holder, letting two processes
 * hold "the same" lock), then a one-byte LockFileEx
 * (LOCKFILE_EXCLUSIVE_LOCK, zeroed OVERLAPPED = lock from offset 0 on the
 * synchronous handle — see allocOverlapped for why not NULL), then
 * UnlockFileEx + CloseHandle. Fail-closed: open/lock/unlock/close failures
 * throw like every other Win32 call in this package; an `action` failure
 * still unlocks (best-effort) and rethrows the original error.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the protected directory (absolute).
 * @param {Function} action - the get-merge-set sequence to serialize.
 * @returns {*} the action's result.
 */
export function withPathLock(api, path, action) {
	const lockPath = lockFilePath(api, path);
	mkdirSync(dirname(lockPath), { recursive: true });
	const handle = api.createFileW(
		lockPath,
		abi.GENERIC_READ | abi.GENERIC_WRITE,
		abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE,
		null,
		abi.OPEN_ALWAYS,
		0,
		null,
	);
	if (isInvalidHandle(handle)) throwLastError(api, "CreateFileW", lockPath);
	const overlapped = allocOverlapped(); // stays zeroed: offset 0, hEvent NULL
	if (api.lockFileEx(handle, abi.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, overlapped) === 0) {
		const win32Code = api.getLastError();
		api.closeHandle(handle); // best-effort on the lock-failure path
		throwWin32(api, "LockFileEx", win32Code, lockPath);
	}

	let result;
	try {
		result = action();
	} catch (error) {
		// Best-effort release on the action-failure path: cleanup failures must
		// not mask the action's error.
		api.unlockFileEx(handle, 0, 1, 0, overlapped);
		api.closeHandle(handle);
		throw error;
	}
	if (api.unlockFileEx(handle, 0, 1, 0, overlapped) === 0) {
		const win32Code = api.getLastError();
		api.closeHandle(handle); // best-effort on the unlock-failure path
		throwWin32(api, "UnlockFileEx", win32Code, lockPath);
	}
	if (api.closeHandle(handle) === 0) throwLastError(api, "CloseHandle", `lock file ${lockPath}`);
	return result;
}

/**
 * Read the directory's current explicit DACL and mandatory label via
 * GetNamedSecurityInfoW.
 * Allocation contract (the POC's RevokeAccess, minus its missing checks): the
 * returned ACL pointer sits INSIDE the security descriptor allocation — only
 * the descriptor may be LocalFree'd, and it must not be freed before
 * SetEntriesInAclW has consumed the ACL. Freeing the ACL pointer itself
 * corrupts the heap (verified the hard way).
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the directory whose DACL and label are read.
 * @returns {{oldAcl: bigint|null, labelAcl: bigint|null, descriptor: bigint|null}} the current explicit
 *   DACL and label ACL (null when the directory carries none) plus their owning descriptor.
 */
export function readCurrentSecurity(api, path) {
	const ownerSlot = allocPtrSlot();
	const groupSlot = allocPtrSlot();
	const daclSlot = allocPtrSlot();
	const saclSlot = allocPtrSlot();
	const descriptorSlot = allocPtrSlot();
	const readResult = api.getNamedSecurityInfoW(
		path,
		abi.SE_FILE_OBJECT,
		abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION,
		ownerSlot,
		groupSlot,
		daclSlot,
		saclSlot,
		descriptorSlot,
	);
	if (readResult !== abi.ERROR_SUCCESS) throwWin32(api, "GetNamedSecurityInfoW", readResult, path);
	return { oldAcl: decodePtr(daclSlot), labelAcl: decodePtr(saclSlot), descriptor: decodePtr(descriptorSlot) };
}

/**
 * Build a mandatory label ACL: one SYSTEM_MANDATORY_LABEL_ACE naming
 * `labelSidPtr` with the no-write-up policy, inheriting as `inheritance` says.
 * Legacy-root migration and manual release pass 0 for an explicit,
 * non-inheritable Medium label; inheritance propagation then removes Low ACEs
 * inherited from the old root. The caller frees the returned ACL with LocalFree
 * (SetNamedSecurityInfoW/SetSecurityInfo copy it); every Win32 call is checked
 * and a half-built ACL is released before the error is thrown.
 * @param {Win32Api} api - the binding table.
 * @param {bigint} labelSidPtr - the integrity SID the label names.
 * @param {number} [inheritance] - the label ACE inheritance flags.
 * @returns {bigint} the ACL carrying the single label ACE.
 */
export function buildLabelAcl(api, labelSidPtr, inheritance = abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) {
	const sidLength = api.getLengthSid(labelSidPtr);
	if (sidLength === 0) throwLastError(api, "GetLengthSid", "mandatory label SID");
	const aclLength = abi.ACL_HEADER_SIZE + abi.MANDATORY_ACE_OVERHEAD + sidLength;
	const acl = api.localAlloc(abi.LPTR, aclLength);
	if (isNullPtr(acl)) throwLastError(api, "LocalAlloc", "mandatory label ACL");
	if (api.initializeAcl(acl, aclLength, abi.ACL_REVISION) === 0) {
		const win32Code = api.getLastError();
		api.localFree(acl); // best-effort on the error path
		throwWin32(api, "InitializeAcl", win32Code, "mandatory label ACL");
	}
	if (
		api.addMandatoryAce(
			acl,
			abi.ACL_REVISION,
			inheritance,
			abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
			labelSidPtr,
		) === 0
	) {
		const win32Code = api.getLastError();
		api.localFree(acl); // best-effort on the error path
		throwWin32(api, "AddMandatoryAce", win32Code, "mandatory label ACL");
	}
	return acl;
}

/**
 * True when the SACL carries the exact inheritable Low label written by the
 * previous grant implementation. Only this shape is eligible for migration.
 * @param {bigint | Buffer | null} labelAcl - the current label ACL pointer (from {@link readCurrentSecurity}).
 * @param {bigint} lowLabelSidPtr - the Low integrity SID to match.
 * @returns {boolean} whether the exact legacy label ACE is present.
 */
function hasExactLabel(labelAcl, lowLabelSidPtr) {
	return !isNullPtr(labelAcl) && readAces(labelAcl).some(
		(ace) =>
			ace.type === abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE &&
			ace.flags === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT &&
			ace.mask === abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP &&
			sameSidAt(/** @type {bigint | Buffer} */ (labelAcl), ace.sidOffset, lowLabelSidPtr, 0),
	);
}

/** Create the Medium SID only when an owned legacy root needs label migration. */
/** @param {Win32Api} api */
function makeMediumLabelSid(api) {
	const sid = allocBytes(abi.SECURITY_MAX_SID_SIZE);
	const sizeSlot = allocUint32();
	encodeUint32(sizeSlot, abi.SECURITY_MAX_SID_SIZE);
	if (api.createWellKnownSid(abi.WinMediumLabelSid, null, sid, sizeSlot) === 0) {
		throwLastError(api, "CreateWellKnownSid", `type ${abi.WinMediumLabelSid}`);
	}
	if (api.isValidSid(sid) === 0) throwLastError(api, "IsValidSid", "CreateWellKnownSid Medium label");
	return sid;
}

/**
 * Merge the single capability entry into either the current DACL or the
 * rebuilt legacy-denyless DACL, then apply it with an optional migration label.
 * A null label selects DACL_SECURITY_INFORMATION only. The descriptor owns
 * `oldAcl`; `rebuiltAcl`, the merged ACL, and a non-null label are independent
 * LocalAlloc allocations. Every path releases its owned allocations, and an
 * apply failure is reported before cleanup failures.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the directory the DACL and optional label edits apply to.
 * @param {Buffer} entries - packed EXPLICIT_ACCESS_W records to merge.
 * @param {bigint|null} oldAcl - the current explicit DACL owned by `descriptor`.
 * @param {bigint|null} labelAcl - the migration Medium label, or null for a DACL-only grant.
 * @param {bigint|null} descriptor - the descriptor allocation owning `oldAcl`.
 * @param {string} label - the caller's name for error details.
 * @param {bigint|null} [rebuiltAcl] - independently owned DACL with the exact legacy deny removed.
 */
function mergeAndApply(api, path, entries, oldAcl, labelAcl, descriptor, label, rebuiltAcl = null) {
	/** @param {bigint|null} pointer */
	const free = (pointer) => {
		if (pointer !== null) api.localFree(pointer);
	};
	const newAclSlot = allocPtrSlot();
	const mergeResult = api.setEntriesInAclW(
		entries.length / abi.EXPLICIT_ACCESS_W_SIZE,
		entries,
		rebuiltAcl ?? oldAcl,
		newAclSlot,
	);
	if (mergeResult !== abi.ERROR_SUCCESS) {
		free(descriptor);
		free(rebuiltAcl);
		free(labelAcl);
		throwWin32(api, "SetEntriesInAclW", mergeResult, `${label}(${path})`);
	}
	const newAcl = decodePtr(newAclSlot);
	if (newAcl === null) {
		free(descriptor);
		free(rebuiltAcl);
		free(labelAcl);
		throwWin32(api, "SetEntriesInAclW", api.getLastError(), `${label}(${path}): null new ACL`);
	}

	// The old descriptor and rebuilt source are dead after the merge. The new
	// ACL and optional label must remain alive until SetNamedSecurityInfoW returns.
	const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
	const freedRebuilt = rebuiltAcl !== null ? api.localFree(rebuiltAcl) : null;
	const information = abi.DACL_SECURITY_INFORMATION | (labelAcl === null ? 0 : abi.LABEL_SECURITY_INFORMATION);
	const applyResult = api.setNamedSecurityInfoW(
		path,
		abi.SE_FILE_OBJECT,
		information,
		null,
		null,
		newAcl,
		labelAcl,
	);
	const freedNew = api.localFree(newAcl);
	const freedLabel = labelAcl !== null ? api.localFree(labelAcl) : null;
	if (applyResult !== abi.ERROR_SUCCESS) throwWin32(api, "SetNamedSecurityInfoW", applyResult, `${label}(${path})`);
	if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) {
		throwLastError(api, "LocalFree", `${label}(${path}) descriptor`);
	}
	if (freedRebuilt !== null && !isNullPtr(freedRebuilt)) {
		throwLastError(api, "LocalFree", `${label}(${path}) rebuilt ACL`);
	}
	if (!isNullPtr(freedNew)) throwLastError(api, "LocalFree", `${label}(${path}) new ACL`);
	if (!isNullPtr(freedLabel)) throwLastError(api, "LocalFree", `${label}(${path}) label ACL`);
}

/**
 * Read the ACL's ACE records through koffi.decode at pointer offsets — no
 * memcpy, no pointer arithmetic beyond the ACE walk itself. Each record carries
 * the ACE header fields, the access mask, and the byte offset of its INLINE
 * SID relative to the ACL pointer. The SID is embedded in the ACE after the
 * 4-byte mask — there is no pointer to read; reading one yields garbage
 * addresses and crashed EqualSid, verified by gdb.
 *
 * `sidOffset` is only meaningful for the fixed-layout ACE types this package
 * inspects (allowed, denied, and mandatory label): other ACE types insert
 * extra fields before their SID or carry no SID at all. A null ACL, an
 * implausible AclSize, or an ACE whose AceSize is too small or runs past
 * AclSize reads as the empty list, so the callers fall back to the apply path,
 * which owns the robust failure handling.
 * @param {bigint | Buffer | null} acl - the ACL pointer (or a Buffer koffi decodes as one).
 * @returns {Array<{type: number, flags: number, mask: number, sidOffset: number}>} the ACE records in order.
 */
export function readAces(acl) {
	if (isNullPtr(acl)) return [];
	const aclSize = decodeUint16At(acl, 2);
	const aceCount = decodeUint16At(acl, 4);
	if (aclSize < abi.ACL_HEADER_SIZE || aclSize > MAX_ACL_SIZE) return []; // implausible: fall back to the merge path
	const aces = [];
	let offset = abi.ACL_HEADER_SIZE; // the first ACE follows the 8-byte ACL header
	for (let index = 0; index < aceCount; index++) {
		// ACE_HEADER: AceType@0, AceFlags@1, AceSize@2 (WORD); Mask@4, inline SID@8.
		const aceSize = decodeUint16At(acl, offset + 2);
		if (aceSize < MIN_ACE_SIZE || offset + aceSize > aclSize) return []; // implausible: fall back to the merge path
		aces.push({
			type: decodeUint8At(acl, offset),
			flags: decodeUint8At(acl, offset + 1),
			mask: decodeUint32At(acl, offset + 4),
			sidOffset: offset + ACE_SID_OFFSET,
		});
		offset += aceSize;
	}
	return aces;
}

/**
 * Copy the ACEs selected by `keep` into a fresh LocalAlloc allocation, keeping
 * their original order and the ACL revision while correcting AceCount/AclSize.
 * The source is copied before it is parsed so the rebuilt bytes never borrow
 * native memory owned by the source security descriptor.
 * @param {Win32Api} api - the binding table.
 * @param {bigint | Buffer | null} acl - the source ACL pointer.
 * @param {(ace: {type: number, flags: number, mask: number, sidOffset: number}) => boolean} keep - ACE predicate.
 * @returns {bigint|null} the rebuilt ACL (caller LocalFree's it), or null for a null source.
 */
export function rebuildAcl(api, acl, keep) {
	if (isNullPtr(acl)) return null;
	const aclSize = decodeUint16At(acl, 2);
	if (aclSize < abi.ACL_HEADER_SIZE || aclSize > MAX_ACL_SIZE) {
		throw new RangeError(`invalid AclSize ${aclSize}`);
	}
	const source = decodeBytes(acl, 0, aclSize);
	const records = [];
	for (const ace of readAces(source)) {
		if (!keep(ace)) continue;
		const offset = ace.sidOffset - ACE_SID_OFFSET;
		const aceSize = source.readUInt16LE(offset + 2);
		records.push(source.subarray(offset, offset + aceSize));
	}
	const newSize = records.reduce((size, record) => size + record.length, abi.ACL_HEADER_SIZE);
	const bytes = Buffer.alloc(newSize);
	source.copy(bytes, 0, 0, abi.ACL_HEADER_SIZE); // preserves AclRevision and the reserved header bytes
	bytes.writeUInt16LE(newSize, 2);
	bytes.writeUInt16LE(records.length, 4);
	let offset = abi.ACL_HEADER_SIZE;
	for (const record of records) {
		record.copy(bytes, offset);
		offset += record.length;
	}
	const rebuilt = api.localAlloc(abi.LPTR, newSize);
	if (isNullPtr(rebuilt)) throwLastError(api, "LocalAlloc", "rebuilt ACL");
	try {
		encodeBytes(rebuilt, bytes);
	} catch (error) {
		api.localFree(rebuilt); // best-effort: preserve the encoding failure
		throw error;
	}
	return rebuilt;
}

/**
 * True when `ace` (one {@link readAces} record) is the EXACT write grant this
 * module would add: the Allow ACE for {@link abi.GRANT_MASK} with OI|CI
 * inheritance naming `sidPtr`.
 * @param {bigint | Buffer} acl - the ACL pointer the record was read from.
 * @param {{type: number, flags: number, mask: number, sidOffset: number}} ace - one ACE record.
 * @param {bigint} sidPtr - the capability SID to match.
 * @returns {boolean} whether the record is the exact grant ACE.
 */
export function isExactGrantAce(acl, ace, sidPtr) {
	return (
		ace.type === abi.ACCESS_ALLOWED_ACE_TYPE &&
		ace.flags === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT &&
		ace.mask === abi.GRANT_MASK &&
		sameSidAt(acl, ace.sidOffset, sidPtr, 0)
	);
}

/**
 * True when `ace` (one {@link readAces} record) is the EXACT ambient-delete
 * deny this module would add: the container-inherited Deny ACE for
 * {@link abi.FILE_DELETE_CHILD} naming `worldSidPtr`.
 * @param {bigint | Buffer} acl - the ACL pointer the record was read from.
 * @param {{type: number, flags: number, mask: number, sidOffset: number}} ace - one ACE record.
 * @param {bigint} worldSidPtr - the Everyone SID to match.
 * @returns {boolean} whether the record is the exact deny ACE.
 */
export function isExactDenyAce(acl, ace, worldSidPtr) {
	return (
		ace.type === abi.ACCESS_DENIED_ACE_TYPE &&
		ace.flags === abi.CONTAINER_INHERIT_ACE &&
		ace.mask === abi.FILE_DELETE_CHILD &&
		sameSidAt(acl, ace.sidOffset, worldSidPtr, 0)
	);
}

/**
 * True when the explicit DACL already carries the EXACT write grant this
 * module would add: the Allow ACE for {@link abi.GRANT_MASK} naming the
 * capability SID.
 * @param {bigint} oldAcl - the current explicit DACL pointer (from {@link readCurrentSecurity}).
 * @param {bigint} sidPtr - the capability SID to match.
 * @returns {boolean} whether the exact grant ACE is already present.
 */
export function hasExactGrant(oldAcl, sidPtr) {
	return readAces(oldAcl).some((ace) => isExactGrantAce(oldAcl, ace, sidPtr));
}

/**
 * True when the explicit DACL carries the EXACT non-inherited ambient-delete
 * deny written by the previous implementation: container inheritance only,
 * FILE_DELETE_CHILD only, naming Everyone. Its presence blocks the fast path
 * and selects precise removal; inherited or otherwise near-miss ACEs stay.
 * @param {bigint} oldAcl - the current explicit DACL pointer (from {@link readCurrentSecurity}).
 * @param {bigint} worldSidPtr - the Everyone SID the deny names.
 * @returns {boolean} whether the exact deny ACE is already present.
 */
export function hasExactDeny(oldAcl, worldSidPtr) {
	return readAces(oldAcl).some((ace) => isExactDenyAce(oldAcl, ace, worldSidPtr));
}

/**
 * Whether one Allow/Deny record names a capability SID. A corrupt inline SID
 * is not evidence of a capability and must not abort authorization-root or
 * residual-tree classification.
 * @param {bigint | Buffer | null} acl - the ACL pointer the record was read from.
 * @param {{type: number, flags: number, mask: number, sidOffset: number}} ace - one ACE record.
 * @returns {boolean} whether the trustee has this package's capability shape.
 */
function isCapabilityAce(acl, ace) {
	if (ace.type !== abi.ACCESS_ALLOWED_ACE_TYPE && ace.type !== abi.ACCESS_DENIED_ACE_TYPE) return false;
	try {
		return isCapabilitySidShape(decodeSidAt(/** @type {bigint | Buffer} */ (acl), ace.sidOffset));
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}

/**
 * True when the DACL carries any Allow or Deny ACE whose trustee is one of
 * this package's capability SIDs ({@link isCapabilitySidShape}), explicit or
 * inherited. Release's residual-tree verification uses this broader predicate.
 * @param {bigint | Buffer | null} acl - the current DACL pointer.
 * @returns {boolean} whether a capability-shaped trustee is present.

 * Only reached for a non-null ACL: `readAces` yields no records for a missing ACL. */
export function hasCapabilityAce(acl) {
	return readAces(acl).some((ace) => isCapabilityAce(acl, ace));
}

/**
 * True when an Allow/Deny record names one of the exact capability SIDs derived
 * for the directory being released. Shape alone is not ownership: foreign
 * software can use the same SID shape, and a SID derived for another path is
 * not evidence for this one.
 * @param {bigint | Buffer} acl - the ACL pointer the record was read from.
 * @param {{type: number, flags: number, mask: number, sidOffset: number}} ace - one ACE record.
 * @param {readonly (bigint | null)[]} ownedSidPtrs - native SIDs derived from this directory's canonical path; entries still to free are non-null.
 * @returns {boolean} whether the trustee exactly matches an owned capability SID.
 */
export function isOwnedCapabilityAce(acl, ace, ownedSidPtrs) {
	if (ace.type !== abi.ACCESS_ALLOWED_ACE_TYPE && ace.type !== abi.ACCESS_DENIED_ACE_TYPE) return false;
	try {
		return ownedSidPtrs.some((sidPtr) => sameSidAt(acl, ace.sidOffset, /** @type {bigint} */ (sidPtr), 0));
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}

/**
 * True when the DACL carries an explicit (not inherited) Allow or Deny ACE
 * naming one of the exact path-derived capability SIDs. Only this evidence
 * authorizes release of the directory itself.
 * @param {bigint | Buffer | null} acl - the current DACL pointer.
 * @param {readonly (bigint | null)[]} ownedSidPtrs - native SIDs derived from this directory's canonical path; entries still to free are non-null.
 * @returns {boolean} whether an explicit owned capability ACE is present.
 */
export function hasExplicitOwnedCapabilityAce(acl, ownedSidPtrs) {
	return readAces(acl).some(
		(ace) => (ace.flags & abi.INHERITED_ACE) === 0 && isOwnedCapabilityAce(/** @type {bigint | Buffer} */ (acl), ace, ownedSidPtrs),
	);
}

/**
 * Grant `GRANT_MASK` (Write+Delete, excluding WRITE_DAC/WRITE_OWNER) to the
 * path capability SID. New grants never add an Everyone deny or a SACL label.
 *
 * `legacy` supplies the old Everyone/Low SIDs solely for one-time migration.
 * An exact explicit deny is rebuilt out of the DACL. The exact inheritable Low
 * label is replaced by a non-inheritable Medium label only when the same path
 * already carries its exact explicit capability grant; a same-shaped SID for
 * another path, an inherited grant, or no capability ACE is not ownership
 * evidence, so foreign Low remains untouched. All work is serialized by the
 * per-path lock and any read/rebuild/merge/apply failure propagates before the
 * runner can spawn a command.
 *
 * The fast path requires the exact grant AND neither legacy item requiring
 * migration. An exact allow alone therefore cannot hide an old deny or Low.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the directory whose DACL gains the grant.
 * @param {bigint} sidPtr - the path capability SID the ACE names.
 * @param {{worldSidPtr: bigint, lowLabelSidPtr: bigint}} [legacy] - old Everyone/Low SIDs used only to recognize and migrate residual state.
 * @returns {{applied: boolean}} whether a DACL/SACL write occurred.
 */
export function grantWrite(api, path, sidPtr, legacy) {
	return withPathLock(api, path, () => {
		const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(api, path);
		const exactGrant = oldAcl !== null && hasExactGrant(oldAcl, sidPtr);
		const removeLegacyDeny = legacy !== undefined && oldAcl !== null && hasExactDeny(oldAcl, legacy.worldSidPtr);
		const migrateLegacyLabel = legacy !== undefined && exactGrant && hasExactLabel(labelAcl, legacy.lowLabelSidPtr);
		if (exactGrant && !removeLegacyDeny && !migrateLegacyLabel) {
			if (descriptor !== null) {
				const freed = api.localFree(descriptor);
				if (!isNullPtr(freed)) throwLastError(api, "LocalFree", `grantWrite(${path}) descriptor`);
			}
			return { applied: false };
		}

		/** @type {bigint|null} */
		let rebuiltAcl = null;
		/** @type {bigint|null} */
		let migrationLabel = null;
		try {
			if (removeLegacyDeny) {
				const source = /** @type {bigint} */ (oldAcl);
				const worldSidPtr = /** @type {bigint} */ (legacy?.worldSidPtr);
				rebuiltAcl = rebuildAcl(api, source, (ace) =>
					(ace.flags & abi.INHERITED_ACE) !== 0 || !isExactDenyAce(source, ace, worldSidPtr));
			}
			if (migrateLegacyLabel) {
				const mediumLabelSid = makeMediumLabelSid(api);
				migrationLabel = buildLabelAcl(api, mediumLabelSid, 0);
			}
		} catch (error) {
			// Best-effort cleanup must not replace the migration failure.
			if (descriptor !== null) api.localFree(descriptor);
			if (rebuiltAcl !== null) api.localFree(rebuiltAcl);
			if (migrationLabel !== null) api.localFree(migrationLabel);
			throw error;
		}
		mergeAndApply(
			api,
			path,
			buildExplicitAccess(sidPtr, abi.GRANT_ACCESS, abi.GRANT_MASK),
			oldAcl,
			migrationLabel,
			descriptor,
			"grantWrite",
			rebuiltAcl,
		);
		return { applied: true };
	});
}
