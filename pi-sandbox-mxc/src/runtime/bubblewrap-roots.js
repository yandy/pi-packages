// @ts-check

import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * MXC mounts its private /dev and /proc after the baseline but before policy
 * mounts. A recursive "/" read-only grant therefore covers both with the
 * host's nodev/proc mounts. Enumerating the other top-level entries preserves
 * host-wide read access without hiding those two backend-managed filesystems.
 */
const PRIVATE_MOUNT_NAMES = new Set(["dev", "proc"]);
const FORBIDDEN_WRITE_ROOTS = new Set(["/", "/dev", "/proc"]);

/**
 * @typedef {object} BubblewrapRootDeps
 * @property {(root: string) => string[]} [readdir]
 * @property {(target: string, mode?: number) => void} [access]
 * @property {(target: string) => { isDirectory: () => boolean }} [stat]
 * @property {(target: string) => string} [realpath]
 */

/** @param {string} value */
function lexicalIdentity(value) {
	return path.posix.normalize(value);
}

/** @param {string} candidate @param {string} parent */
function isAtOrBelow(candidate, parent) {
	return candidate === parent || candidate.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/**
 * @param {string} value
 * @param {BubblewrapRootDeps} deps
 */
function resolvedIdentity(value, deps) {
	try {
		return deps.realpath?.(value) ?? realpathSync.native(value);
	} catch {
		return lexicalIdentity(value);
	}
}

/**
 * Write roots have already passed directory validation, so a resolution
 * failure aborts instead of falling back to a spelling a symlink could evade.
 * @param {string} value
 * @param {BubblewrapRootDeps} deps
 */
function writeRootIdentity(value, deps) {
	const realpath = deps.realpath ?? realpathSync.native;
	return realpath(value);
}

/**
 * Discover the top-level host entries that remain readable inside Bubblewrap.
 * Entries the host user cannot read are omitted rather than turning every
 * launch into a mount failure. A top-level entry whose resolved path is a
 * write root or lies beneath one is omitted from the read-only list: a more
 * specific read-only alias (for example /bin -> /usr/bin) would otherwise
 * override a writable parent such as /usr.
 *
 * Enumeration failure propagates: silently falling back to ["/"] would again
 * cover the private /dev and /proc mounts.
 *
 * @param {readonly string[]} writeRoots
 * @param {BubblewrapRootDeps} [deps]
 * @returns {string[]}
 */
export function discoverBubblewrapReadonlyRoots(writeRoots, deps = {}) {
	const readdir = deps.readdir ?? readdirSync;
	const access = deps.access ?? accessSync;
	const stat = deps.stat ?? statSync;

	const writableIdentities = [];
	for (const root of writeRoots) {
		const identity = writeRootIdentity(root, deps);
		if (FORBIDDEN_WRITE_ROOTS.has(identity)) {
			if (identity === "/") {
				throw new Error(`Bubblewrap write root must not be the filesystem root: ${root}`);
			}
			throw new Error(`Bubblewrap write root must not replace the backend-managed /dev or /proc mount: ${root}`);
		}
		writableIdentities.push(identity);
	}
	const roots = [];
	for (const name of readdir("/")) {
		if (PRIVATE_MOUNT_NAMES.has(name)) continue;
		const candidate = `/${name}`;
		try {
			access(candidate, constants.R_OK);
			if (stat(candidate).isDirectory()) access(candidate, constants.X_OK);
		} catch {
			continue;
		}
		const identity = resolvedIdentity(candidate, deps);
		if (writableIdentities.some((root) => isAtOrBelow(identity, root))) continue;
		roots.push(candidate);
	}
	return roots.sort();
}
