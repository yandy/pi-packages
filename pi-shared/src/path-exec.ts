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

import { detectHost, hostFor } from "./host.js";

/** Inputs to {@link enumeratePathCandidates}; every field defaults to the current process. */
export interface PathCandidateOptions {
	/** Environment to read `PATH` / `PATHEXT` from. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Target platform (not necessarily the host): picks the path API, separator and expansion. */
	platform?: NodeJS.Platform;
	/** Base for empty and relative `PATH` entries. Default: `process.cwd()`. */
	cwd?: string;
}

/**
 * Enumerate the paths a `PATH` lookup would probe for `command`, in probe order.
 *
 * Pure: no `fs` calls, no caching, and no opinion about which candidate is acceptable. The
 * lookup rules live on the host adapter; this function only picks the adapter for `options.platform`
 * (default: the running platform). Returns an empty array when `command` is empty or POSIX `PATH`
 * is missing.
 */
export function enumeratePathCandidates(command: string, options: PathCandidateOptions = {}): string[] {
	const host = hostFor(options.platform ?? detectHost().platform);
	return host.pathCandidates(command, {
		env: options.env ?? process.env,
		cwd: options.cwd ?? process.cwd(),
	});
}
