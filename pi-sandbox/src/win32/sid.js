// @ts-check
/**
 * Deterministic capability SIDs for the Windows ACL sandbox backend.
 *
 * The per-workspace write identity is a `S-1-4-x-y` SID derived from the
 * canonical workspace path: a deterministic per-workspace identity, so every
 * confined execution of the same workspace — across sessions and restarts —
 * carries the SAME write SID and the standing workspace ACE materializes once
 * per workspace per machine. The temp write identity (`S-1-4-x-y-1`) is the
 * deterministic identity of the granted temp root — the session temp dir
 * under `%TEMP%\pi-sandbox\`, one per session — whose fixed third
 * sub-authority domain-separates it from every two-sub-authority workspace
 * SID, so the two can never be confused. Each granted extra writable root gets its own capability SID
 * (`S-1-4-x-y-2`) derived from its canonical path under the hash domain label
 * `"extra\0"`; the label and the fixed third sub-authority (`-2`)
 * domain-separate it from both the workspace SID (no third sub-authority) and
 * the temp SID (`-1`). No identity carries session state: every SID derives
 * purely from the path the runner is given and each grant is replayed
 * idempotently. The ACEs on the workspace and extra roots are standing (never
 * revoked); the session temp dir's grant lives only as long as that
 * directory.
 *
 * The callers pass canonical paths (`realpathSync.native`) — these functions
 * are pure and never touch the filesystem. `canonicalSidInput` only folds
 * spelling differences (separators, trailing separators, Windows case) so two
 * spellings of one directory derive one SID; NTFS is case-insensitive, so a
 * case difference must not mint a second half-granted capability. The folded
 * form is the canonical Windows spelling used for derivation: upper-case drive
 * letter, lower-case remainder. The derivation functions stay byte-sensitive
 * (the caller's contract), so the golden SID vectors pin the formula itself.
 *
 * Derivation ported verbatim from deepseek-harness (MIT):
 * packages/sandbox/sandbox-windows-acl/src/workspace-sid.ts.
 * @module
 */

import { createHash } from "node:crypto";

/** SDDL prefix of a Windows capability SID whose sub-authorities are 30-bit values. */
const CAPABILITY_SID_PREFIX = "S-1-4-";

/** Largest 30-bit unsigned value; sub-authorities are reduced into `[1, 2^30 - 1]`. */
const SUB_AUTHORITY_MODULUS = 2 ** 30 - 1;

/** Matches any drive-letter path (`C:\...`, `C:/...`). */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** Matches a UNC share root (`\\server\share`); it is the shortest form of that volume path. */
const UNC_SHARE_ROOT = /^\\\\[^\\]+\\[^\\]+/;

/**
 * Whether a path is spelled the way only Windows spells paths (drive-letter or
 * UNC). This backend always receives Windows paths; a POSIX path cannot be
 * matched by these shapes, so POSIX inputs stay case-sensitive.
 * @param {string} path - the separator-normalized path.
 */
function isWindowsSpelled(path) {
	return process.platform === "win32" || DRIVE_PATH.test(path) || path.startsWith("\\\\");
}

/**
 * Length of the shortest prefix that must not be stripped from a directory
 * path: a drive root (`C:\`) or UNC share root (`\\server\share`) keeps its
 * trailing separator; everything else keeps at least its first character.
 * @param {string} path - the separator-normalized path.
 */
function rootFloor(path) {
	if (DRIVE_PATH.test(path)) return 3;
	const share = UNC_SHARE_ROOT.exec(path);
	if (share !== null) return share[0].length;
	// A bare `\\server` or device path (`\\.\C:`) has no share component to
	// stop stripping at; leave it exactly as spelled.
	if (path.startsWith("\\\\")) return path.length;
	return 1;
}

/**
 * Fold the spelling of a Windows directory path so that every spelling of one
 * directory derives the same capability SID. Strips trailing `\`/`/` (keeping
 * `C:\` and `\\server\share` roots), unifies `/` to `\`, and case-folds
 * Windows-spelled paths (on a win32 host, every path — NTFS is
 * case-insensitive) to the canonical drive-upper/rest-lower form. Performs no
 * filesystem access: the caller has already resolved the path with
 * `realpathSync.native`.
 *
 * Windows paths only: the output is not a valid POSIX path (a POSIX input
 * comes back with its separators rewritten to `\`). Extended-length and
 * device-prefixed spellings (`\\?\...`, `\\.\...`) and a bare drive letter
 * with no separator (for example `c:`) are OUTSIDE this function's contract:
 * they are not normalized to their canonical equivalents.
 * @param {string} path - a canonical absolute Windows directory path.
 * @returns the normalized spelling handed to the SID hash.
 */
export function canonicalSidInput(path) {
	let normalized = path.replaceAll("/", "\\");
	const floor = rootFloor(normalized);
	while (normalized.length > floor && normalized.endsWith("\\")) {
		normalized = normalized.slice(0, -1);
	}
	if (!isWindowsSpelled(normalized)) return normalized;
	normalized = normalized.toLowerCase();
	// Keep the drive letter upper-case: `realpathSync.native` renders `C:` so,
	// and the golden vectors are the SIDs of that spelling.
	return /^[a-z]:/.test(normalized) ? normalized[0].toUpperCase() + normalized.slice(1) : normalized;
}

/**
 * Derive a capability SID from a hash domain label and the identity string.
 * The two sub-authorities are 30-bit (`% 2^30 + 1`), matching the capability
 * shape the token and ACE layers carry.
 * @param {string[]} domain - hash domain labels fed in order (serves as the
 *   derivation separator, e.g. `"temp\0"`).
 * @param {string} identity - the canonical path the capability identifies.
 * @param {string} [suffix] - extra sub-authority for SID-level domain separation.
 * @returns {string} the SDDL string form.
 */
function capabilitySid(domain, identity, suffix) {
	let hash = createHash("sha256");
	for (const label of domain) hash = hash.update(label, "utf8");
	const digest = hash.update(identity, "utf8").digest();
	const first = (digest.readUInt32LE(0) % SUB_AUTHORITY_MODULUS) + 1;
	const second = (digest.readUInt32LE(4) % SUB_AUTHORITY_MODULUS) + 1;
	return `${CAPABILITY_SID_PREFIX}${first}-${second}${suffix === undefined ? "" : `-${suffix}`}`;
}

/**
 * Derive the workspace's write SID (`S-1-4-x-y`; 30-bit sub-authorities,
 * matching the capability shape the token and ACE layers carry).
 * @param {string} workspaceRoot - the canonical workspace path.
 * @returns the SDDL string form.
 */
export function workspaceWriteSid(workspaceRoot) {
	return capabilitySid([], workspaceRoot);
}

/**
 * Derive the granted temp root's write SID. The absolute path of the granted
 * temp root (canonicalized by the caller) is the capability identity; the
 * fixed third sub-authority (`-1`) domain-separates the result from every
 * two-sub-authority workspace SID.
 * @param {string} tempDir - the granted temp root's absolute path (canonicalized by the
 * caller).
 * @returns the SDDL string form.
 */
export function tempWriteSid(tempDir) {
	return capabilitySid(["temp\0"], tempDir, "1");
}

/**
 * Derive an extra writable directory's write SID. The canonical path of the
 * extra root (canonicalized by the caller) is the capability identity; unlike
 * `workspaceWriteSid`/`tempWriteSid`, this function is called once per extra
 * writable root, so every extra root carries its own capability SID. The fixed
 * third sub-authority (`-2`) is a SID-level domain separator from the workspace
 * SID (no third sub-authority) and the temp SID (`-1`), and the hash domain
 * label (`"extra\0"`) separates the derivation itself, so the three
 * derivations can never produce the same SID for one path.
 * @param {string} dir - the extra writable root's canonical absolute path (canonicalized
 * by the caller).
 * @returns the SDDL string form.
 */
export function extraWriteSid(dir) {
	return capabilitySid(["extra\0"], dir, "2");
}

/**
 * Reject a temp root nested strictly inside the workspace. The temp grant's
 * inheritable ACE would cover directories below the temp root that also sit
 * inside the workspace, blurring the two capabilities' semantics. The reverse
 * nesting (workspace inside temp) is allowed: it is redundant authorization,
 * not an error; equal roots are allowed too.
 * @param {string} workspaceRoot - the workspace root that carries the standing ACE.
 * @param {string} tempRoot - the temp root that carries the temp ACE.
 */
export function assertGrantRootsDisjoint(workspaceRoot, tempRoot) {
	const workspace = canonicalSidInput(workspaceRoot);
	const temp = canonicalSidInput(tempRoot);
	if (workspace.length === 0) return;
	// Compare on a separator boundary: `C:\work` must not match `C:\workshop`.
	const prefix = workspace.endsWith("\\") ? workspace : `${workspace}\\`;
	if (temp.startsWith(prefix)) {
		throw new Error(
			`Windows ACL temp root must not be inside the workspace: workspace=${workspaceRoot}; temp=${tempRoot}`,
		);
	}
}

/**
 * Whether a decoded SID is one of this package's three capability shapes:
 * authority 4 with either two sub-authorities (workspace SID) or three whose
 * last value is 1 (temp SID) or 2 (extra writable root SID). The caller decodes
 * with `ffi.decodeSidAt`. Any other authority (including the integrity label
 * authority 16 and well-known SIDs) and any other sub-authority count or
 * suffix is rejected, so a capability ACE can be told apart from an unrelated
 * ACE naming the same directory.
 * @param {{authority: bigint, subAuthorities: number[]}} sid - decoded SID
 *   fields.
 * @returns {boolean} true for the workspace, temp, and extra shapes.
 */
export function isCapabilitySidShape({ authority, subAuthorities }) {
	// Capability SIDs are S-1-4-...; each capability keeps the 1/2 domain
	// separator its derivation (`tempWriteSid`/`extraWriteSid`) appends.
	if (authority !== 4n) return false;
	if (subAuthorities.length === 2) return true;
	if (subAuthorities.length !== 3) return false;
	return subAuthorities[2] === 1 || subAuthorities[2] === 2;
}
