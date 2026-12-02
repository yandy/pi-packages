/**
 * Layered JSON config reader shared by workspace extensions.
 *
 * Every consumer stores configuration in two optional JSON files: a global file
 * under the host agent directory and a per-project file under the host's project
 * config directory. This module owns only the read skeleton — the directories,
 * validation, merge policy, invalid-file reporting and any caching stay with the
 * caller.
 *
 * No host runtime imports (`getAgentDir`, `CONFIG_DIR_NAME`) and no cross-call
 * state: the caller passes the resolved directories in and decides what to do
 * when a layer cannot be read.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where the two config files live and how their contents are validated and merged. */
export interface LayeredConfigSource<T> {
	/** Directory holding the global file (the host agent dir, resolved by the caller). */
	agentDir: string;
	/** Project root; the project file lives at `<cwd>/<configDirName>/<filename>`. */
	cwd: string;
	/** Host project config directory name, e.g. `.pi`. Required — no default is assumed. */
	configDirName: string;
	/** Base filename used in both layers, e.g. `"subagents.json"`. */
	filename: string;
	/**
	 * Validate and coerce parsed JSON into a partial config object.
	 * Drop unknown or invalid fields; return `{}` for unrecognised shapes.
	 */
	sanitize: (raw: unknown) => Partial<T>;
	/**
	 * Merge the two layers (global first, project second).
	 * Defaults to a shallow spread with project keys winning. Supply this to merge
	 * nested objects field-by-field or to reproduce per-field fallbacks.
	 */
	merge?: (global: Partial<T>, project: Partial<T>) => Partial<T>;
	/**
	 * Called once per layer that exists but cannot be read, parsed or sanitized.
	 * `error` is the read / JSON.parse error or whatever `sanitize` threw.
	 */
	onInvalid?: (info: { layer: "global" | "project"; path: string; error: unknown }) => void;
}

/**
 * Load the merged view of the global and project config files.
 *
 * - A missing file is not an error: that layer contributes `{}` and `onInvalid`
 *   is not called.
 * - A file that exists but cannot be read, parsed or sanitized contributes `{}`
 *   and is reported through `onInvalid` when provided.
 * - Layers are merged with a shallow spread (project wins) unless `merge` is given.
 *
 * Never throws for file/parse/sanitize failures and keeps no state between calls.
 */
export function loadLayeredConfig<T>(source: LayeredConfigSource<T>): Partial<T> {
	const { agentDir, cwd, configDirName, filename, sanitize, merge, onInvalid } = source;
	const global = readLayer("global", join(agentDir, filename), sanitize, onInvalid);
	const project = readLayer("project", join(cwd, configDirName, filename), sanitize, onInvalid);
	return merge ? merge(global, project) : { ...global, ...project };
}

/** Read one layer: missing → `{}` silently, any failure → `{}` plus `onInvalid`. */
function readLayer<T>(
	layer: "global" | "project",
	path: string,
	sanitize: (raw: unknown) => Partial<T>,
	onInvalid: LayeredConfigSource<T>["onInvalid"],
): Partial<T> {
	try {
		if (!existsSync(path)) return {};
		return sanitize(JSON.parse(readFileSync(path, "utf-8")));
	} catch (error) {
		onInvalid?.({ layer, path, error });
		return {};
	}
}
