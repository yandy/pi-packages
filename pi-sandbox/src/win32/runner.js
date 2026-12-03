/**
 * The Windows ACL confinement runner: the standalone entry the pi-sandbox
 * seam spawns in place of the caller's command. It derives the capability
 * SIDs, replays the idempotent grants, builds the WRITE_RESTRICTED token,
 * spawns the wrapped argv under it inside a kill-on-close Job with the
 * caller's stdio inherited, and mirrors the child's exit code.
 *
 * Stable argv contract (the TS seam builds it):
 *   [node, runner.js, '--workspace', <dir>, '--temp', <dir>,
 *    ('--writable', <dir>)..., '--mode', <read-only|workspace-write>,
 *    '--', <argv...>]
 *
 * Deltas from the deepseek-harness reference (`sandbox-windows-acl/src/runner.ts`)
 * by design:
 *  - No `AclSandbox` indirection: `main` orchestrates the Task 4/5/6 functions
 *    directly. The runner derives its own capability SIDs (no `--write-sid` /
 *    `--temp-write-sid` seam flags), and both grants are STANDING — there is no
 *    `dispose()` and no `revokeWrite`. The session temp dir is removed by the
 *    extension when the session ends, never by the runner.
 *  - TMP/TEMP are not rewritten here (`lpEnvironment` stays NULL in `proc.js`):
 *    the TypeScript seam already points them at the session temp dir, which is
 *    the granted `--temp` root (one per session).
 *  - `fail` here only throws `RunnerFailure`; the entry branch prints exactly
 *    one `windows-acl-run: <detail>` line and owns the 127 exit.
 *  - Every granted root is exempted from the Low label before the grant is
 *    applied (`grantWrite`'s beforeApply hook, inside the same per-path lock):
 *    multi-hard-link images get an explicit Medium label first. Candidates
 *    that could not be exempted print ONE `windows-acl-label: …` stderr line —
 *    non-fatal by contract: it never changes the exit code and is not a
 *    runner failure. `read-only` grants nothing, so it exempts nothing.
 *
 * Ordering that is load-bearing:
 *  - `assertGrantRootsDisjoint` runs before any Win32 call (workspace-write).
 *  - `SetConsoleCtrlHandler(null, 1)` is installed before the spawn so the
 *    runner survives Ctrl+C long enough to mirror the child's exit status.
 *  - Both SIDs derive through `canonicalSidInput` so two spellings of one
 *    directory cannot mint two capability identities.
 *  - The token default-DACL patch names temp → workspace → Everyone, so
 *    objects created inside the temp tree never acquire the shared workspace
 *    capability.
 *  - `read-only` grants nothing: no `grantWrite`, no capability SID enters the
 *    restricting list, and no SID string is parsed. The default-DACL patch
 *    still runs (with Everyone) — see §4.6 of the design — otherwise the
 *    confined process could not create anonymous stdio pipes.
 *  - The child starts in the RUNNER's cwd (`process.cwd()`), never the
 *    workspace root: the TypeScript seam already spawned the runner in the
 *    tool's cwd, and the workspace is an authorization root, not a chdir
 *    target, so overriding it here would silently change directory for every
 *    call whose cwd differs from the workspace root.
 *
 * Plain ESM JavaScript on purpose: the runner entry executes in a standalone
 * node process and Node refuses TypeScript type-stripping inside node_modules,
 * where the published extension lives. Relative imports here must keep the
 * `.js` extension.
 * @module
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as abi from "./abi.js";
import { grantWrite } from "./acl.js";
import { parseArgs, requireDirectory, RUNNER_FAILURE_EXIT, RUNNER_SIGNATURE, RunnerFailure } from "./cli.js";
import { allocPtrSlot, decodePtr, throwLastError, win32 } from "./ffi.js";
import { exemptMultiLinkImages, formatExemptionLine } from "./label.js";
import { spawnInheritedJobProcess, waitForProcessExit } from "./proc.js";
import { assertGrantRootsDisjoint, canonicalSidInput, extraWriteSid, tempWriteSid, workspaceWriteSid } from "./sid.js";
import {
	createRestrictedToken,
	findLogonSid,
	makeWellKnownSid,
	openCurrentProcessToken,
	restrictTokenIntegrity,
	setTokenDefaultDaclGrant,
} from "./token.js";

/**
 * Unwind with a `RunnerFailure`, the failure vocabulary the entry branch
 * classifies on. The caller owns reporting.
 * @param {string} detail - `windows-acl-run: <detail>` payload.
 * @returns {never}
 */
function fail(detail) {
	throw new RunnerFailure(detail);
}

/**
 * Parse an SDDL SID string into a native SID pointer allocated by
 * ConvertStringSidToSidW. The allocation is process-lifetime on purpose: the
 * runner never revokes and exits with the child, so there is nothing to free.
 * @param {object} api - the binding table.
 * @param {string} sidString - the `S-1-4-…` capability SID.
 * @returns {bigint} the parsed SID pointer (never null).
 */
function parseSid(api, sidString) {
	const sidSlot = allocPtrSlot();
	if (api.convertStringSidToSidW(sidString, sidSlot) === 0) throwLastError(api, "ConvertStringSidToSidW", sidString);
	const sid = decodePtr(sidSlot);
	if (sid === null) throwLastError(api, "ConvertStringSidToSidW", sidString);
	return sid;
}

/**
 * Run one confined command end to end and return its exit code. Injectable
 * for tests: `deps.api` replaces the Win32 binding table, `deps.spawn(token,
 * options)` replaces the spawner, `deps.wait(process)` replaces the wait, and
 * `deps.stderr` replaces `process.stderr` (the non-fatal exemption line).
 * Production defaults resolve `win32()`, `spawnInheritedJobProcess`, and
 * `waitForProcessExit` inside `main`, so importing this module stays
 * side-effect-free apart from the entry branch.
 * @param {string[]} rawArgs - argv without the `node` + script prefix.
 * @param {object} [deps] - test seams.
 * @returns {Promise<number>} the confined child's exit code.
 */
export async function main(rawArgs, deps = {}) {
	const parsed = parseArgs(rawArgs);
	// All roots are validated in both modes: a provider bug that passes
	// a bogus root must fail loudly at the runner boundary, never mid-child.
	requireDirectory("--workspace", parsed.workspace);
	requireDirectory("--temp", parsed.temp);
	for (const dir of parsed.writables) requireDirectory("--writable", dir);
	if (parsed.mode === "workspace-write") assertGrantRootsDisjoint(parsed.workspace, parsed.temp);

	const api = deps.api ?? (await win32());
	const stderr = deps.stderr ?? process.stderr;
	const spawn = deps.spawn ?? ((token, options) => spawnInheritedJobProcess(api, { ...options, token }));
	const wait = deps.wait ?? ((childProcess) => waitForProcessExit(api, childProcess));

	// Ignore this process's own CTRL+C: the confined child (same console) keeps
	// handling its own; the runner must survive to mirror the child's exit code.
	if (api.setConsoleCtrlHandler(null, 1) === 0) {
		fail(`SetConsoleCtrlHandler failed (Win32 ${api.getLastError()})`);
	}

	const workspaceRoot = canonicalSidInput(parsed.workspace);
	const tempRoot = canonicalSidInput(parsed.temp);
	const workspaceSid = parsed.mode === "workspace-write" ? workspaceWriteSid(workspaceRoot) : undefined;
	const tempSid = parsed.mode === "workspace-write" ? tempWriteSid(tempRoot) : undefined;
	const extraRoots = parsed.mode === "workspace-write"
		? [...new Set(parsed.writables.map(canonicalSidInput))]
		: [];

	const currentToken = openCurrentProcessToken(api);
	const lowLabelSid = makeWellKnownSid(api, abi.WinLowLabelSid);
	const mediumLabelSid = makeWellKnownSid(api, abi.WinMediumLabelSid);
	const worldSid = makeWellKnownSid(api, abi.WinWorldSid);
	// Every granted root exempts its multi-hard-link images from the Low label
	// BEFORE the apply writes it (the explicit Medium label survives the
	// inheritable Low one). Best effort: unexempted candidates only produce the
	// single non-fatal stderr line; the grant proceeds either way.
	const grant = (root, sidPtr) => {
		grantWrite(api, root, sidPtr, lowLabelSid, worldSid, {
			beforeApply: () => {
				const report = exemptMultiLinkImages(api, root, mediumLabelSid);
				if (report.failures.length > 0) stderr.write(`${formatExemptionLine(report)}\n`);
			},
		});
	};
	const writeSids = [];
	if (workspaceSid !== undefined && tempSid !== undefined) {
		const workspaceSidPtr = parseSid(api, workspaceSid);
		const tempSidPtr = parseSid(api, tempSid);
		grant(parsed.workspace, workspaceSidPtr);
		grant(parsed.temp, tempSidPtr);
		writeSids.push(workspaceSidPtr, tempSidPtr);
		for (const extraRoot of extraRoots) {
			const extraSidPtr = parseSid(api, extraWriteSid(extraRoot));
			grant(extraRoot, extraSidPtr);
			writeSids.push(extraSidPtr);
		}
	}
	const logonSid = findLogonSid(api, currentToken);
	const token = createRestrictedToken(api, currentToken, logonSid, writeSids, { world: worldSid }, parsed.mode);
	restrictTokenIntegrity(api, token, lowLabelSid);
	// temp → workspace → Everyone: new objects created inside the temp tree must
	// not acquire the shared workspace capability.
	setTokenDefaultDaclGrant(api, token, writeSids[1] ?? writeSids[0] ?? worldSid);
	// Inherit the runner's own cwd: the TypeScript seam spawned this process in
	// the caller's cwd, so the child must start there too (never the workspace
	// root, which is only an authorization root).
	const child = spawn(token, { command: parsed.command, args: parsed.args, cwd: process.cwd() });
	return wait(child.process);
}

/**
 * Whether this module is the process entry point (`node runner.js …`) and not
 * an import from a test or another module. Both sides are realpath-resolved:
 * under a symlinked install (`npm link`) `process.argv[1]` is the symlink while
 * `import.meta.url` is the real path, so a bare URL comparison would be false
 * and `main` would never run — the process would exit 0 with NO signature
 * line, which the TypeScript classifier reads as success (a silent fail-open).
 * Any resolution failure returns false: not being an entry point is the safe
 * reading when the comparison cannot be made.
 * @returns {boolean} true when `process.argv[1]` resolves to this file.
 */
function isEntryPoint() {
	const entry = process.argv[1];
	if (entry === undefined) return false;
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
	} catch {
		return false;
	}
}

if (isEntryPoint()) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${RUNNER_SIGNATURE}: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = RUNNER_FAILURE_EXIT;
		},
	);
}
