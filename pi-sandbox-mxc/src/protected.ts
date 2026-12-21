import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { canonicalPath } from "./policy";

/** Test seams for deriving the project configuration directory. */
export interface ProtectedPathHooks {
	/** Defaults to the host's CONFIG_DIR_NAME. */
	configDirName?: string;
}

/**
 * Return a safe single path segment for pi's project config directory.
 * Empty values, separators, and dot traversal names are rejected because they
 * would protect the workspace itself or one of its ancestors.
 */
export function protectedConfigDirName(hooks: ProtectedPathHooks = {}): string | null {
	const name = hooks.configDirName ?? CONFIG_DIR_NAME;
	if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
		return null;
	}
	return name;
}

/** Lexical path of the workspace's project config directory. */
export function projectConfigDir(workspaceRoot: string, hooks: ProtectedPathHooks = {}): string | null {
	const name = protectedConfigDirName(hooks);
	return name === null ? null : join(workspaceRoot, name);
}

/** Realpath form used after symlink resolution; missing paths keep their spelling. */
export function canonicalProjectConfigDir(workspaceRoot: string, hooks: ProtectedPathHooks = {}): string | null {
	const root = projectConfigDir(workspaceRoot, hooks);
	return root === null ? null : canonicalPath(root);
}

/** A backend cannot safely mount/protect a symlink destination; fail closed before spawn. */
export class ProtectedRootUnsafeError extends Error {
	constructor(path: string, detail = "project config path is a symlink or cannot be inspected") {
		super(`sandbox: ${path}: ${detail}; refusing to run the command`);
		this.name = "ProtectedRootUnsafeError";
	}
}
