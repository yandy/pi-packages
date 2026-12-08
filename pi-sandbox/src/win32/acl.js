// @ts-check
/**
 * ACL editing primitives: grant a capability SID on a directory via
 * SetEntriesInAclW + SetNamedSecurityInfoW (the same calls the POC uses, with
 * the failure handling the POC lacks). Every API call is checked and every
 * failure is reported with the API name, the exact Win32 code, the formatted
 * system text, and the affected path.
 *
 * Each grant applies three edits in ONE SetNamedSecurityInfoW call: the
 * capability-SID allow ACE, a Deny ACE that removes the ambient
 * `FILE_DELETE_CHILD` right from the world SID, and a Low no-write-up
 * mandatory label ({@link buildLabelAcl}). The deny is what keeps one
 * granted root out of another's reach: Windows also authorizes a delete from
 * the parent directory's `FILE_DELETE_CHILD` right, which the token's
 * write-restricted intersection does not reach, and every granted root carries
 * the Low label that clears the integrity check.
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
	allocOverlapped,
	allocPtrSlot,
	decodeBytes,
	decodePtr,
	decodeSidAt,
	decodeUint8At,
	decodeUint16At,
	decodeUint32At,
	encodeBytes,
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
 * both kinds; the ambient-delete deny narrows it to containers because
 * FILE_DELETE_CHILD is meaningless on a file and its bit would otherwise
 * spread through the file's inherited mask.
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
 * The default inherits to subcontainers and objects so later children carry
 * the same label; labelling a single object (an image exemption, the release
 * clear) passes 0. The caller frees the returned ACL with LocalFree
 * (SetNamedSecurityInfoW/SetSecurityInfo copy it); every Win32 call is checked
 * and a half-built ACL is released before the error is thrown.
 * @param {Win32Api} api - the binding table.
 * @param {bigint} labelSidPtr - the integrity SID the label names (Low for a write grant, Medium for an image exemption or a release clear).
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
 * True when the label ACL already carries the EXACT label this module would
 * add (mandatory-label ACE, OI|CI inheritance, no-write-up policy, the Low
 * SID), so a re-grant can skip the eager full-tree propagation.
 * @param {bigint} labelAcl - the current label ACL pointer (from {@link readCurrentSecurity}).
 * @param {bigint} lowLabelSidPtr - the Low integrity SID to match.
 * @returns {boolean} whether the exact label ACE is already present.
 */
function hasExactLabel(labelAcl, lowLabelSidPtr) {
	return readAces(labelAcl).some(
		(ace) =>
			ace.type === abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE &&
			ace.flags === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT &&
			ace.mask === abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP &&
			sameSidAt(labelAcl, ace.sidOffset, lowLabelSidPtr, 0),
	);
}

/**
 * Shared tail of grantWrite: merge `entries` into `oldAcl`
 * (null = no explicit DACL yet; SetEntriesInAclW builds one from scratch),
 * free the descriptor before applying the merged ACL, apply the merged DACL
 * together with the Low label in one SetNamedSecurityInfoW call, then free
 * every ACL this call owns — checking each call and reporting with the
 * caller's label. The entry count derives from the buffer, so a grant can
 * carry its capability ACE and its ambient-delete deny in one merge.
 * This package only grants, so the label edit is ALWAYS "apply".
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the directory the DACL and label edits apply to.
 * @param {Buffer} entries - packed EXPLICIT_ACCESS_W records to merge.
 * @param {bigint|null} oldAcl - the current explicit DACL (from {@link readCurrentSecurity}).
 * @param {bigint} labelAcl - the Low mandatory label ACL to apply alongside the DACL.
 * @param {bigint|null} descriptor - the descriptor allocation owning `oldAcl`.
 * @param {string} label - the caller's name for error details.
 */
function mergeAndApply(api, path, entries, oldAcl, labelAcl, descriptor, label) {
	const newAclSlot = allocPtrSlot();
	const mergeResult = api.setEntriesInAclW(entries.length / abi.EXPLICIT_ACCESS_W_SIZE, entries, oldAcl, newAclSlot);
	if (mergeResult !== abi.ERROR_SUCCESS) {
		if (descriptor !== null) api.localFree(descriptor); // frees the ACL block too
		api.localFree(labelAcl);
		throwWin32(api, "SetEntriesInAclW", mergeResult, `${label}(${path})`);
	}
	const newAcl = decodePtr(newAclSlot);
	if (newAcl === null) {
		if (descriptor !== null) api.localFree(descriptor);
		api.localFree(labelAcl);
		throwWin32(api, "SetEntriesInAclW", api.getLastError(), `${label}(${path}): null new ACL`);
	}

	// The descriptor block (oldAcl included) is dead after the merge — free it
	// before applying, exactly like the POC.
	const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
	const applyResult = api.setNamedSecurityInfoW(
		path,
		abi.SE_FILE_OBJECT,
		abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION,
		null,
		null,
		newAcl,
		labelAcl,
	);
	const freedNew = api.localFree(newAcl);
	const freedLabel = api.localFree(labelAcl);
	if (applyResult !== abi.ERROR_SUCCESS) throwWin32(api, "SetNamedSecurityInfoW", applyResult, `${label}(${path})`);
	if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) {
		throwLastError(api, "LocalFree", `${label}(${path}) descriptor`);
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
 * True when the explicit DACL already carries the EXACT ambient-delete deny:
 * the container-inherited Deny ACE for {@link abi.FILE_DELETE_CHILD} naming
 * the world SID. It is part of the idempotent skip, so a root granted by an
 * earlier build receives the deny on its next provision. The deny never
 * carries OI|CI: the right is evaluated on directories, and inheriting its bit
 * onto files would deny every FILE_ALL_ACCESS/GENERIC_ALL open inside the root
 * (0x40 is a member of that mask).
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
 * Grant `GRANT_MASK` (Write+Delete, displays as "Modify") to the capability SID
 * on `path`, deny the world SID the ambient `FILE_DELETE_CHILD` right, and
 * apply the Low mandatory label — one merge. The deny inherits to containers
 * only: the right is evaluated on directories, and inheriting its bit onto
 * files would deny every `FILE_ALL_ACCESS`/`GENERIC_ALL` open inside the root
 * (0x40 is a member of that mask). The capability ACE's DELETE bit is then the
 * only delete authority inside the root, so a file whose own DACL grants no
 * DELETE is no longer deletable through its parent's rights.
 *
 * Idempotent: the exact ACE, deny, and label together SKIP the
 * SetNamedSecurityInfoW apply, which would otherwise re-propagate the
 * identical descriptor across the whole tree (eager inheritance; minutes on
 * large workspaces). Otherwise read-merge-write, so pre-existing explicit ACEs
 * survive. Runs under the per-path lock. The directory must be owned by the
 * caller AND grant WRITE_OWNER (the label lives in the SACL; owner-implicit
 * rights cover only READ_CONTROL and WRITE_DAC) — a Full-control workspace
 * satisfies both.
 *
 * `hooks.beforeApply` runs inside the lock, after the exact ACE/deny/label
 * triple missed and BEFORE anything is written, so a caller can make edits
 * that must survive the apply (an explicit Medium label on a shared image is
 * not overwritten by the inheritable Low one). It runs inside the try block
 * that owns the descriptor allocation: a throwing hook releases it once and
 * the original error propagates, like a throwing `buildLabelAcl`. The exact
 * triple skip calls neither `beforeApply` nor `afterApply`.
 * `hooks.afterApply` runs inside the same lock after mergeAndApply succeeds,
 * so a caller can repair objects linked into the tree during the apply. On the
 * exact-skip path `hooks.afterSkip` runs after the descriptor is freed; the
 * return value remains `{ applied: false }`. Any throwing hook propagates.
 * @param {Win32Api} api - the binding table.
 * @param {string} path - the directory whose DACL and label gain the grant (the workspace or temp root).
 * @param {bigint} sidPtr - the capability SID the ACE names.
 * @param {bigint} lowLabelSidPtr - the Low integrity SID the mandatory label names.
 * @param {bigint} worldSidPtr - the Everyone SID the ambient-delete deny names.
 * @param {{beforeApply?: () => void, afterApply?: () => void, afterSkip?: () => void}} [hooks] - grant lifecycle hooks, all called inside the lock.
 * @returns {{applied: boolean}} whether the security descriptor was written (`false` = the exact triple already stood).
 */
export function grantWrite(api, path, sidPtr, lowLabelSidPtr, worldSidPtr, hooks = {}) {
	return withPathLock(api, path, () => {
		const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(api, path);
		if (
			oldAcl !== null &&
			labelAcl !== null &&
			hasExactGrant(oldAcl, sidPtr) &&
			hasExactDeny(oldAcl, worldSidPtr) &&
			hasExactLabel(labelAcl, lowLabelSidPtr)
		) {
			// The exact ACE, deny, and label stand: releasing the descriptor is the whole operation.
			if (descriptor !== null) {
				const freed = api.localFree(descriptor);
				if (!isNullPtr(freed)) throwLastError(api, "LocalFree", `grantWrite(${path}) descriptor`);
			}
			hooks.afterSkip?.();
			return { applied: false };
		}
		let label;
		try {
			hooks.beforeApply?.();
			label = buildLabelAcl(api, lowLabelSidPtr);
		} catch (error) {
			// The read already owns a descriptor allocation; release it before the
			// hook or label failure propagates.
			if (descriptor !== null) api.localFree(descriptor);
			throw error;
		}
		mergeAndApply(
			api,
			path,
			Buffer.concat([
				buildExplicitAccess(worldSidPtr, abi.DENY_ACCESS, abi.FILE_DELETE_CHILD, abi.CONTAINER_INHERIT_ACE),
				buildExplicitAccess(sidPtr, abi.GRANT_ACCESS, abi.GRANT_MASK),
			]),
			oldAcl,
			label,
			descriptor,
			"grantWrite",
		);
		hooks.afterApply?.();
		return { applied: true };
	});
}
