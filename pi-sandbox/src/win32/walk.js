// @ts-check
/**
 * Subtree traversal for the Windows ACL sandbox backend.
 *
 * Two callers need the same guarantees: labelling multi-hard-link executables
 * before granting a workspace, and verifying a released directory tree. Both
 * walk a tree the sandbox does not fully control, so the walk
 *
 * - never follows a reparse point (junction or symbolic link): a reparse point
 *   can leave the tree or point back at an ancestor, so it is neither visited
 *   nor descended into;
 * - spells every path for the handle APIs (`toNtPath`), which reaches paths
 *   beyond MAX_PATH on win32 and is the identity elsewhere;
 * - never aborts: a throwing `visit` or a directory that cannot be listed is
 *   collected in `failures` and the walk continues.
 *
 * The walk is iterative depth-first with an explicit stack — a deep tree must
 * not exhaust the call stack.
 *
 * Plain ESM JavaScript on purpose: the runner entry executes in a standalone
 * node process and Node refuses TypeScript type-stripping inside node_modules,
 * where the published extension lives. Relative imports here must keep the
 * `.js` extension.
 * @module
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { toNtPath } from "./ffi.js";

/**
 * Walk every entry below `root` in depth-first order.
 *
 * `root` itself is not visited; only its descendants are. Directories are
 * visited before their contents, and a `visit` failure never prevents
 * descending into that directory.
 * @param {string} root - directory to walk, spelled for the handle APIs or not.
 * @param {(path: string, entry: import("node:fs").Dirent) => void} visit -
 *   receives each entry's path (`\\?\`-spelled on win32) and its directory entry.
 * @returns {{ failures: Array<{ path: string, error: unknown }> }} entries the
 *   walk could not handle, each with the path spelling `visit` would have seen.
 */
export function walkTree(root, visit) {
	/** @type {Array<{ path: string, error: unknown }>} */
	const failures = [];
	/** @type {string[]} */
	const pending = [toNtPath(root)];
	while (pending.length > 0) {
		const dir = /** @type {string} */ (pending.pop());
		/** @type {import("node:fs").Dirent[]} */
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			failures.push({ path: dir, error });
			continue;
		}
		for (const entry of entries) {
			// Reparse points would let the walk escape the tree or loop; skip them.
			if (entry.isSymbolicLink()) continue;
			const path = join(dir, entry.name);
			try {
				visit(path, entry);
			} catch (error) {
				failures.push({ path, error });
			}
			if (entry.isDirectory()) pending.push(path);
		}
	}
	return { failures };
}
