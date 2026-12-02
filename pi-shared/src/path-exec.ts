/**
 * PATH candidate enumeration shared by the workspace extensions.
 *
 * Every consumer that looks up an external command by name has to expand a command name
 * against `PATH` first: the caller then decides whether a candidate is acceptable
 * (`existsSync`, a minimum file size, an `X_OK` check, an injected predicate). This module
 * owns only the candidate list — it never touches the filesystem, never caches a result and
 * never validates a candidate, so a caller's accept policy stays visible at the call site.
 *
 * The lookup rules are centralized here: before this module existed each caller re-implemented
 * them and Windows lost on some copies (a `Path`-cased variable was ignored, `PATHEXT` was
 * replaced by a hardcoded `.exe` list, relative `PATH` entries were joined onto a different base
 * than the caller's workspace).
 *
 * - `PATH` is split on `:` on POSIX and on `;` on Windows. Windows environment variable
 *   names are matched case-insensitively (`pAtH` is `PATH`), POSIX names are not.
 * - Windows expands every candidate with `PATHEXT` (default `.COM;.EXE;.BAT;.CMD`) and puts
 *   the bare command first for each directory. A command that already carries an extension
 *   (`playwright.cmd`) is never stacked with `PATHEXT` — the old behaviour produced
 *   `playwright.cmd.CMD`, a name that never exists.
 * - An empty entry means the `cwd` itself and a relative entry resolves against `cwd`.
 *   `cwd` defaults to `process.cwd()`; callers that resolve against a different root (the
 *   sandbox tool-storage passes the canonical workspace) pass it explicitly. An explicitly empty
 *   `PATH` is one empty entry. A missing `PATH` produces no candidates on POSIX, while Windows
 *   retains its command-search behavior and treats it as one empty entry.
 * - Candidates are deduplicated Windows-case-insensitively and POSIX-verbatim, so a
 *   `PATH` that lists the same directory twice or in two spellings is probed once.
 */

import { posix, win32 } from "node:path";

/** Inputs to {@link enumeratePathCandidates}; every field defaults to the current process. */
export interface PathCandidateOptions {
	/** Environment to read `PATH` / `PATHEXT` from. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Target platform (not necessarily the host): picks the path API, separator and expansion. */
	platform?: NodeJS.Platform;
	/** Base for empty and relative `PATH` entries. Default: `process.cwd()`. */
	cwd?: string;
}

/** Windows default we apply when `PATHEXT` is missing or empty. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * Read one environment variable.
 *
 * Windows names are case-insensitive, so a shell that exports `Path` instead of `PATH`
 * still has to be found; POSIX names are case-sensitive and are read as written.
 */
function envValue(env: NodeJS.ProcessEnv, name: string, caseInsensitive: boolean): string | undefined {
	const direct = env[name];
	if (direct !== undefined || !caseInsensitive) return direct;
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : env[key];
}

/**
 * Command spellings a Windows lookup may produce, in probe order.
 *
 * The bare command comes first (`PATHEXT`-less shims and extensionless binaries) and each
 * `PATHEXT` spelling follows. Commands that already carry an extension are used verbatim:
 * `node.exe` is `node.exe`, never `node.exe.COM`.
 */
function windowsNames(command: string, pathext: string | undefined): string[] {
	const names = [command];
	if (win32.extname(command) !== "") return names;
	const seen = new Set<string>([command.toLowerCase()]);
	const extensions = pathext === undefined || pathext.length === 0 ? DEFAULT_PATHEXT : pathext;
	for (const extension of extensions.split(";")) {
		if (extension.length === 0) continue;
		const name = `${command}${extension}`;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		names.push(name);
	}
	return names;
}

/**
 * Enumerate the paths a `PATH` lookup would probe for `command`, in probe order.
 *
 * Pure: no `fs` calls, no caching, no host imports, and no opinion about which candidate
 * is acceptable. Returns an empty array when `command` is empty or POSIX `PATH` is missing.
 */
export function enumeratePathCandidates(command: string, options: PathCandidateOptions = {}): string[] {
	if (command.length === 0) return [];
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const isWindows = platform === "win32";
	const path = isWindows ? win32 : posix;

	const pathValue = envValue(env, "PATH", isWindows);
	// POSIX has no PATH search list when PATH is unset. Only an explicitly empty value is an
	// empty entry (the cwd); Windows deliberately retains cwd probing for both unset and empty.
	if (pathValue === undefined && !isWindows) return [];

	const names = isWindows ? windowsNames(command, envValue(env, "PATHEXT", true)) : [command];
	const entries = (pathValue ?? "").split(isWindows ? ";" : ":");
	const seen = new Set<string>();
	const candidates: string[] = [];
	for (const entry of entries) {
		const directory = path.resolve(cwd, entry.length === 0 ? "." : entry);
		for (const name of names) {
			const candidate = path.join(directory, name);
			const key = isWindows ? candidate.toLowerCase() : candidate;
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push(candidate);
		}
	}
	return candidates;
}
