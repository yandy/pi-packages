// pi-sandbox/tests/win32/e2e.test.ts
/**
 * Windows-only end-to-end suite (design spec §10.2). It drives the REAL runner
 * as a subprocess — real restricted token, real DACL grants, real kill-on-close
 * Job — and is therefore the only evidence in this repository that the Windows
 * confinement works outside the mocked Win32 binding table that Tasks 1-16 test
 * on Linux.
 *
 * Deliberate boundaries:
 *  - The child is always reached through
 *    `node <pkg>/src/win32/runner.js --workspace <ws> --temp <tmp> --mode <m> -- <argv...>`
 *    exactly like the production seam builds it. `runner.js` is never imported
 *    here — importing it would bypass the process boundary that is under test.
 *  - Cases that need a live pi session (PowerShell language mode, hard-link
 *    aliasing, the Job teardown of a timed-out grandchild, two-session
 *    isolation, the pi-side acceptance of an inactive `powershell` tool
 *    registration, and the diagnosis-skill catalog) are NOT faked here; they
 *    live in
 *    `docs/superpowers/verification/2026-10-03-windows-acl-acceptance.md`.
 *  - The `bash` refusal and the denial-guard cases are pure TypeScript-layer
 *    assertions, so they run on every platform and live in
 *    `tests/unit/e2e-guards.test.ts`; this file only carries what needs the real
 *    Win32 API.
 *  - Fixtures live under `os.homedir()`, never under `os.tmpdir()`: releases
 *    before the session temp dir (spec 2026-12-02) granted the REAL `%TEMP%`
 *    as `--temp`, and that grant is inheritable and standing, so on a machine
 *    that ran such a release a fixture planted under `%TEMP%` would inherit
 *    the capability ACE and flip the denial cases green for the wrong reason.
 *    `assertFixtureRootOutsideTmpdir` turns that into a loud failure instead of
 *    a silent green. The session temp dir itself does live under `%TEMP%` —
 *    that is the production layout, and only its own cases plant fixtures there.
 *  - Denial evidence is split: the non-zero exit and the host file's state
 *    (survival / non-creation) are the locale-independent proof of the
 *    boundary; the English-only denial dialects are asserted separately
 *    (`expectDenialDialect`) and only where the text comes from Node's own
 *    errno layer. On a localized Windows the `cmd`/PowerShell/.NET messages are
 *    localized — a classification gap, not a boundary gap; the acceptance
 *    checklist records it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyDenial, classifyRunnerFailure } from "../../src/confine";
import { backendFor } from "../../src/backends";
import { canonicalPath, writableRoots } from "../../src/policy";
import { windowsAclRunnerArgv } from "../../src/backends/windows-acl";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import { createPermissionState } from "../../src/permission";
import { createSandboxTools } from "../../src/tools";
import { createSessionTemp } from "../../src/session-temp";
import { resetToolStoragePlanCache } from "../../src/tool-storage/detect";
import { resetToolStorageWarnings } from "../../src/tool-storage/materialize";
import * as abi from "../../src/win32/abi.js";
import { buildExplicitAccess, buildLabelAcl, readCurrentSecurity } from "../../src/win32/acl.js";
import { allocPtrSlot, decodePtr, throwLastError, throwWin32, win32 } from "../../src/win32/ffi.js";
import { canonicalSidInput, workspaceWriteSid } from "../../src/win32/sid.js";
import { makeWellKnownSid } from "../../src/win32/token.js";

const RUNNER = fileURLToPath(new URL("../../src/win32/runner.js", import.meta.url));
const RELEASE = fileURLToPath(new URL("../../src/win32/release.js", import.meta.url));
const RUNNER_SIGNATURE = "windows-acl-run: ";

/**
 * A grant eagerly propagates the inheritable ACE over the granted tree, which
 * can take seconds on a large tree; later invocations hit the exact-match skip.
 * Legacy fixtures also exercise one-time DACL/SACL migration. Every case gets
 * a generous budget so that propagation is not misread as a hang.
 */
const E2E_TIMEOUT = 180_000;
const SPAWN_TIMEOUT = E2E_TIMEOUT - 15_000;

interface ConfinedResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

interface RunOverrides {
	/** Defaults to `canonicalPath(fixture workspace)` — the seam always passes canonical roots. */
	workspace?: string;
	/** Defaults to `canonicalPath(fixture granted temp)`; the session temp cases pass a directory created directly under the real `%TEMP%`. */
	temp?: string;
	/**
	 * Defaults to the test process's cwd. The runner inherits its own cwd into
	 * the child (`runner.js` never chdirs: the workspace is an authorization
	 * root, not a chdir target), so moving the child's cwd means moving the
	 * runner's — this option does that. Only the bare-relative-`NUL` case needs
	 * it: a relative path resolves against the child's cwd, so that case must
	 * move the cwd (not the name) to place the file inside/outside the granted
	 * workspace.
	 */
	cwd?: string;
	/** Additional configured roots, emitted exactly like the production seam. */
	writables?: readonly string[];
}

/** One `node -e <source> [args...]` child argv. */
function nodeScript(source: string, args: readonly string[] = []): string[] {
	return [process.execPath, "-e", source, ...args];
}

/**
 * Spawn the real runner with the production argv shape and capture the child's
 * stdio. Throws on spawn failure (ENOENT, or the spawnSync timeout expiring)
 * with the captured stderr so the failure names the actual boundary.
 */
function runConfined(mode: "read-only" | "workspace-write", args: readonly string[], overrides: RunOverrides = {}): ConfinedResult {
	const argv = [
		RUNNER,
		"--workspace",
		overrides.workspace ?? canonicalPath(workspace),
		"--temp",
		overrides.temp ?? canonicalPath(grantedTemp),
		...(overrides.writables ?? []).flatMap((dir) => ["--writable", canonicalPath(dir)]),
		"--mode",
		mode,
		"--",
		...args,
	];
	const result = spawnSync(process.execPath, argv, {
		encoding: "utf8",
		timeout: SPAWN_TIMEOUT,
		windowsHide: true,
		cwd: overrides.cwd ?? process.cwd(),
	});
	if (result.error !== undefined) {
		throw new Error(`failed to spawn the runner: ${result.error.message}\nstderr:\n${result.stderr ?? ""}`);
	}
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Both streams: `cmd` builtins may render their errors on stdout, not stderr. */
function denialText(result: ConfinedResult): string {
	return `${result.stderr}\n${result.stdout}`;
}

/**
 * Assert the confined child was denied at the boundary: it reported failure
 * (when the command's failure path sets an exit code at all) and the failure
 * is NOT the runner itself.
 *
 * The runner-failure guard is load-bearing: a broken runner fails with
 * `windows-acl-run: Win32 <API> failed (5): Access is denied. …`, whose
 * FormatMessageW text is itself one of the denial dialects on an English host.
 * Without the guard such a run would satisfy a dialect search while the child
 * never executed.
 *
 * This deliberately carries no dialect assertion: the dialect text is
 * locale-coupled (see `expectDenialDialect`), while the exit status is the
 * locale-independent half of the evidence. The host-side file state — survival
 * on a delete, non-creation on a write — is the other half and stays with each
 * case.
 */
function expectDenied(result: ConfinedResult, options: { requireNonZeroExit?: boolean } = {}): void {
	if (options.requireNonZeroExit ?? true) {
		expect(result.status, `expected a non-zero exit; output:\n${denialText(result)}`).not.toBe(0);
	}
	const fatal = classifyRunnerFailure(result.status, result.stderr, backendFor("windows-acl").failureRules);
	expect(
		fatal,
		`runner failed before the command ran — a runner failure is never a denial; output:\n${denialText(result)}`,
	).toBeUndefined();
}

/** First denial dialect present in `stderr` — the stream production classifies. */
function matchedDenialSignature(result: ConfinedResult): string | undefined {
	const lower = result.stderr.toLowerCase();
	return backendFor("windows-acl").denialSignatures.find((signature) => lower.includes(signature));
}

/**
 * Assert production's `classifyDenial` would recognize this failure: a
 * windows-acl dialect (Ruling 7) in STDERR — stderr only, like
 * `src/confine.ts`. A `cmd` builtin can print its denial on stdout, which
 * production does not classify (recorded in the acceptance checklist §7).
 *
 * Called only where the text comes from Node's own errno layer (`EPERM:
 * operation not permitted`), which is English on every locale. The
 * `cmd`/PowerShell/.NET deny paths assert the locale-independent boundary
 * evidence instead (non-zero exit + host file survival): their message text is
 * localized on a localized Windows, where the sandbox still denies but the
 * tool cannot annotate the denial.
 */
function expectDenialDialect(result: ConfinedResult): void {
	expect(matchedDenialSignature(result), `no windows-acl denial dialect in stderr:\n${denialText(result)}`).toBeDefined();
}

/** Assert a denied write/delete left nothing behind, cleaning up a leak first. */
function expectHostFileNotCreated(path: string): void {
	const leaked = existsSync(path);
	if (leaked) rmSync(path, { force: true });
	expect(leaked, `${path} must not exist after the confined command`).toBe(false);
}

/**
 * Base directory for every filesystem fixture: a per-run directory under the
 * user home — deliberately NOT under `os.tmpdir()`.
 *
 * Grants are inheritable and standing (design §4.7; never revoked), and the
 * releases before the session temp dir granted the whole real `%TEMP%`. A
 * fixture planted under `%TEMP%` on a machine that ran such a release sits
 * inside a tree with a standing capability ACE: the "outside" denial cases
 * would then fail on a machine whose confinement works, and the
 * workspace-allow cases could pass for the wrong reason.
 * `assertFixtureRootOutsideTmpdir` makes that invariant a hard failure.
 */
function fixtureBaseDir(): string {
	return homedir();
}

/** Windows paths fold case; children are matched on a separator boundary. */
function isPathInside(candidate: string, ancestor: string): boolean {
	const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
	const child = fold(canonicalPath(candidate)).replace(/[\\/]+$/u, "");
	const parent = fold(canonicalPath(ancestor)).replace(/[\\/]+$/u, "");
	return child === parent || child.startsWith(`${parent}\\`) || child.startsWith(`${parent}/`);
}

/** Fail loudly when a fixture root would sit inside a granted temp root. */
function assertFixtureRootOutsideTmpdir(path: string): void {
	if (isPathInside(path, tmpdir())) {
		throw new Error(
			`fixture root ${path} is inside os.tmpdir() (${tmpdir()}): an earlier release granted the real %TEMP%, ` +
				"whose standing ACE would leak into the fixture",
		);
	}
}

/**
 * The only fixtures that sit inside the real `%TEMP%`: the session temp dir
 * cases, whose granted root must live where production puts it
 * (`%TEMP%\pi-sandbox\<session id>`). Each is created directly under
 * `os.tmpdir()` and removed by `afterEach` (the owning user keeps DELETE on its
 * own objects even after the standing grant).
 */
const realTempFixtures: string[] = [];

function makeRealTempFixture(): string {
	const dir = mkdtempSync(join(canonicalPath(tmpdir()), "pi-sandbox-e2e-temp-"));
	realTempFixtures.push(dir);
	return dir;
}

/** pwsh when installed, Windows PowerShell 5.1 otherwise (spec §10.2 names both deny paths). */
function resolvePowerShell(): string {
	const pathDirs = (process.env.PATH ?? "").split(delimiter);
	for (const name of ["pwsh.exe", "powershell.exe"]) {
		for (const dir of pathDirs) {
			if (dir.length > 0 && existsSync(join(dir, name))) return join(dir, name);
		}
	}
	return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function psLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * `icacls` output for one path: the observable evidence for every label/ACE
 * assertion below. The well-known names are English on this machine and on CI
 * (`Mandatory Label\Medium Mandatory Level:(NW)` for an explicit
 * non-inheritable label, `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` for
 * an inherited one, `S-1-4-…` for a capability ACE, `Everyone:(CI)(DENY)(S,DC)`
 * for the ambient-delete deny). A non-zero exit fails here with both streams so
 * the caller's assertion never runs on truncated evidence.
 */
function icaclsText(path: string): string {
	const result = spawnSync("icacls", [path], { encoding: "utf8", windowsHide: true });
	const streams = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error === undefined ? "" : result.error.message}`;
	expect(result.status, `icacls ${path} failed (status ${String(result.status)}):\n${streams}`).toBe(0);
	return result.stdout ?? "";
}

/** One trimmed `icacls` stdout line per mandatory-label ACE the object carries. */
function labelLines(text: string): string[] {
	return text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.includes("Mandatory Label"));
}

/**
 * The ACL text of a directory, used as the release case's evidence.
 *
 * An earlier version probed the deny by opening the directory for
 * FILE_ALL_ACCESS — but a directory handle requires FILE_FLAG_BACKUP_SEMANTICS,
 * and a caller holding SeBackupPrivilege (the elevated built-in Administrator
 * that windows-latest runs as) bypasses the DACL with that flag, so the probe
 * succeeded there while failing for an ordinary account here. ACL text is
 * privilege-independent: the inherited capability ACE, the ambient-delete deny
 * and the Low label are either there or not.
 */
function expectAcl(
	path: string,
	expectations: { capabilityAce: boolean; ambientDeny: boolean; lowLabel: boolean },
	when: string,
): void {
	const text = icaclsText(path);
	expect(text.includes("S-1-4-"), `${path} ${when} carry the inherited capability ACE:\n${text}`).toBe(
		expectations.capabilityAce,
	);
	// icacls 的渲染随 Windows 构建变：19045 上是 `Everyone:(CI)(DENY)(S,DC)`，
	// 26xxx 上是 `(I)(CI)(DENY)(DC)`（没有 S）。只认 DENY 与 DC 两项。
	const deniesDeleteChild = text.split(/\r?\n/u).some((line) => line.includes("(DENY)") && /\bDC\b/u.test(line));
	expect(deniesDeleteChild, `${path} ${when} carry the ambient-delete deny:\n${text}`).toBe(expectations.ambientDeny);
	expect(text.includes("Low Mandatory Level"), `${path} ${when} carry the Low label:\n${text}`).toBe(
		expectations.lowLabel,
	);
}

/**
 * Reproduce the previous implementation's exact root state on one test fixture:
 * path capability allow + Everyone FILE_DELETE_CHILD deny + inheritable Low.
 * This is setup for migration/release cases, never part of the new runner path.
 */
async function plantLegacyGrant(path: string): Promise<void> {
	const api = await win32();
	let descriptor: bigint | null = null;
	let newAcl: bigint | null = null;
	let labelAcl: bigint | null = null;
	let capabilitySid: bigint | null = null;
	try {
		const lowSid = makeWellKnownSid(api, abi.WinLowLabelSid);
		const worldSid = makeWellKnownSid(api, abi.WinWorldSid);
		const sidSlot = allocPtrSlot();
		const sddl = workspaceWriteSid(canonicalSidInput(path));
		if (api.convertStringSidToSidW(sddl, sidSlot) === 0) throwLastError(api, "ConvertStringSidToSidW", sddl);
		capabilitySid = decodePtr(sidSlot);
		if (capabilitySid === null) throwLastError(api, "ConvertStringSidToSidW", sddl);
		const current = readCurrentSecurity(api, path);
		descriptor = current.descriptor;
		labelAcl = buildLabelAcl(api, lowSid);
		const entries = Buffer.concat([
			buildExplicitAccess(worldSid, abi.DENY_ACCESS, abi.FILE_DELETE_CHILD, abi.CONTAINER_INHERIT_ACE),
			buildExplicitAccess(capabilitySid, abi.GRANT_ACCESS, abi.GRANT_MASK),
		]);
		const newAclSlot = allocPtrSlot();
		const merged = api.setEntriesInAclW(2, entries, current.oldAcl, newAclSlot);
		if (merged !== abi.ERROR_SUCCESS) throwWin32(api, "SetEntriesInAclW", merged, `legacy fixture ${path}`);
		newAcl = decodePtr(newAclSlot);
		if (newAcl === null) throwLastError(api, "SetEntriesInAclW", `legacy fixture ${path}`);
		const applied = api.setNamedSecurityInfoW(
			path,
			abi.SE_FILE_OBJECT,
			abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION,
			null,
			null,
			newAcl,
			labelAcl,
		);
		if (applied !== abi.ERROR_SUCCESS) throwWin32(api, "SetNamedSecurityInfoW", applied, `legacy fixture ${path}`);
	} finally {
		// All four are LocalAlloc/ConvertStringSidToSidW allocations. The fixture
		// process exits no command if setup fails; cleanup here is best effort so
		// it cannot hide the Win32 error that made the fixture unusable.
		for (const allocation of [labelAcl, newAcl, descriptor, capabilitySid]) {
			if (allocation !== null) api.localFree(allocation);
		}
	}
}

/**
 * Grandchild probe run inside the confined child: one spawn with `stdio:'pipe'`
 * and one with `stdio:'ignore'`. The probe reports both outcomes separately so
 * a pipe-specific failure cannot be confused with process creation itself.
 */
const GRANDCHILD_PROBE = `
const { spawnSync } = require("node:child_process");
const piped = spawnSync(process.execPath, ["-e", ""], { stdio: "pipe" });
const ignored = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
process.stdout.write(JSON.stringify({
	pipedStatus: piped.status,
	pipedErrorCode: piped.error ? piped.error.code : null,
	ignoredStatus: ignored.status,
	ignoredErrorCode: ignored.error ? ignored.error.code : null
}) + "\\n");
`;

// Fixtures are inside the Windows-only describe; the all-platform guards live in
// tests/unit/e2e-guards.test.ts.
let root = "";
let workspace = "";
/** The privately granted temp root; the workspace is disjoint from it. */
let grantedTemp = "";

describe("windows-acl end-to-end (real runner)", () => {
	beforeEach(() => {
		// The fixture root must be outside the real `%TEMP%` (see fixtureBaseDir):
		// assert it loudly rather than let a re-run inherit the standing temp
		// grant and misread a working confinement.
		root = mkdtempSync(join(fixtureBaseDir(), "pi-sandbox-e2e-"));
		try {
			assertFixtureRootOutsideTmpdir(root);
		} catch (error) {
			// The assertion is a safety net; do not leak the fixture it rejected.
			rmSync(root, { recursive: true, force: true });
			throw error;
		}
		workspace = mkdtempSync(join(root, "workspace-"));
		grantedTemp = mkdtempSync(join(root, "granted-temp-"));
	});

	afterEach(() => {
		resetToolStoragePlanCache();
		resetToolStorageWarnings();
		vi.unstubAllEnvs();
		// Grants may have left Low labels and deny ACEs behind; the owning user
		// still holds DELETE on every object, so recursive cleanup is safe.
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		while (realTempFixtures.length > 0) {
			const fixture = realTempFixtures.pop();
			if (fixture !== undefined) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});

	it("allows a workspace write under workspace-write", { timeout: E2E_TIMEOUT }, () => {
		const target = join(workspace, "child-created.txt");
		const result = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'ok'); console.log('written');", [target]),
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("written");
		expect(readFileSync(target, "utf8")).toBe("ok");
	});

	it("denies a write outside the granted roots", { timeout: E2E_TIMEOUT }, () => {
		const outsideDir = join(root, "outside");
		mkdirSync(outsideDir);
		const target = join(outsideDir, "denied.txt");
		const result = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x')", [target]),
		);
		expectDenied(result);
		expectDenialDialect(result);
		expectHostFileNotCreated(target);
	});

	it("extra writable dirs: the seam emits --writable and the confined command can write", { timeout: E2E_TIMEOUT }, () => {
		const extra = join(root, "extra-writable");
		mkdirSync(extra);
		const seam = windowsAclRunnerArgv(
			{
				mode: "workspace-write",
				workspaceRoot: canonicalPath(workspace),
				tempRoot: canonicalPath(grantedTemp),
				extraRoots: [canonicalPath(extra)],
			},
			{ node: process.execPath, runner: RUNNER },
		);
		const writableIndex = seam.indexOf("--writable");
		expect(writableIndex, `the windows-acl seam must emit --writable: ${seam.join(" ")}`).toBeGreaterThanOrEqual(0);
		expect(seam[writableIndex + 1]).toBe(canonicalPath(extra));

		const target = join(extra, "allowed.txt");
		const allowed = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'ok')", [target]),
			{ writables: [extra] },
		);
		expect(allowed.status, allowed.stderr).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("ok");
		expectAcl(extra, { capabilityAce: true, ambientDeny: false, lowLabel: false }, "must, after the extra-root grant,");
	});

	it("adds no Low label or Everyone deny and leaves host delete/replace usable", { timeout: E2E_TIMEOUT }, () => {
		const child = join(workspace, "child");
		mkdirSync(child);
		const target = join(child, "host-managed.txt");
		writeFileSync(target, "original");
		const granted = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(granted.status, granted.stderr).toBe(0);
		expectAcl(workspace, { capabilityAce: true, ambientDeny: false, lowLabel: false }, "must, after the new grant,");
		expectAcl(child, { capabilityAce: true, ambientDeny: false, lowLabel: false }, "must, after inheritance,");

		writeFileSync(target, "host-write");
		const replacement = join(child, "replacement.txt");
		writeFileSync(replacement, "host-replacement");
		renameSync(replacement, target);
		expect(readFileSync(target, "utf8")).toBe("host-replacement");
		rmSync(target);
		expect(existsSync(target)).toBe(false);
	});

	it("migrates an exact legacy root, clears inherited Low, then takes the fast path", { timeout: E2E_TIMEOUT }, async () => {
		const child = join(workspace, "child");
		mkdirSync(child);
		writeFileSync(join(child, "file.txt"), "x");
		await plantLegacyGrant(workspace);
		expectAcl(workspace, { capabilityAce: true, ambientDeny: true, lowLabel: true }, "must, before migration,");
		expectAcl(child, { capabilityAce: true, ambientDeny: true, lowLabel: true }, "must, before migration,");

		const migrated = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(migrated.status, migrated.stderr).toBe(0);
		expectAcl(workspace, { capabilityAce: true, ambientDeny: false, lowLabel: false }, "must, after migration,");
		expectAcl(child, { capabilityAce: true, ambientDeny: false, lowLabel: false }, "must, after migration,");
		expect(labelLines(icaclsText(workspace))).toEqual([String.raw`Mandatory Label\Medium Mandatory Level:(NW)`]);
		const migratedAcl = icaclsText(workspace);

		const second = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(second.status, second.stderr).toBe(0);
		expect(icaclsText(workspace)).toBe(migratedAcl);
	});

	it("release.js restores a legacy root and refuses a directory that was never granted", { timeout: E2E_TIMEOUT }, async () => {
		const child = join(workspace, "child");
		mkdirSync(child);
		writeFileSync(join(child, "file.txt"), "x");
		await plantLegacyGrant(workspace);
		expect(icaclsText(workspace)).toContain("S-1-4-");
		expectAcl(child, { capabilityAce: true, ambientDeny: true, lowLabel: true }, "must, before the release,");

		const outside = join(root, "outside");
		mkdirSync(outside);
		const outsideBefore = icaclsText(outside);

		const released = spawnSync(process.execPath, [RELEASE, workspace], {
			encoding: "utf8",
			timeout: SPAWN_TIMEOUT,
			windowsHide: true,
		});
		expect(released.status, released.stderr).toBe(0);
		expect(JSON.parse(released.stdout.trim())).toEqual({
			path: canonicalPath(workspace),
			capabilityAcesRemoved: 1,
			denyAceRemoved: true,
			residualLow: 0,
			residualAces: 0,
			unopenable: 0,
			unopenablePaths: [],
		});
		const after = icaclsText(workspace);
		expect(after, `${workspace} must lose the capability ACE`).not.toContain("S-1-4-");
		expect(after, `${workspace} must lose the ambient-delete deny`).not.toContain("(DENY)(S,DC)");
		expect(after, `${workspace} must end at an explicit Medium label`).toContain("Medium Mandatory Level:(NW)");
		expect(icaclsText(child), `${child} must lose the inherited capability ACE`).not.toContain("S-1-4-");
		expect(icaclsText(child), `${child} must lose the inherited Low label`).not.toContain("Low Mandatory Level");
		expectAcl(child, { capabilityAce: false, ambientDeny: false, lowLabel: false }, "must not, after the release,");

		// A directory this package never granted is refused, and inspecting it is
		// the only thing that happens to it.
		const refused = spawnSync(process.execPath, [RELEASE, outside], {
			encoding: "utf8",
			timeout: SPAWN_TIMEOUT,
			windowsHide: true,
		});
		expect(refused.status, refused.stderr).toBe(1);
		expect(JSON.parse(refused.stdout.trim())).toEqual({
			path: canonicalPath(outside),
			error: "not a sandbox authorization root",
		});
		expect(icaclsText(outside)).toBe(outsideBefore);
	});

	function toolStoragePowerShell(enabled: boolean) {
		const home = join(root, "storage-home");
		const local = join(root, "storage-local");
		const roaming = join(root, "storage-roaming");
		const agent = join(root, "storage-agent");
		const bin = join(root, "storage-bin");
		for (const path of [home, local, roaming, agent, bin]) mkdirSync(path, { recursive: true });
		writeFileSync(join(bin, "pnpm.cmd"), "@echo off\r\n");
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("LOCALAPPDATA", local);
		vi.stubEnv("APPDATA", roaming);
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
		// Inherited overrides must never redirect an e2e grant into the host's real stores.
		for (const name of [
			"UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "PIP_CACHE_DIR", "npm_config_cache", "NPM_CONFIG_CACHE",
			"COREPACK_HOME", "PNPM_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
			"YARN_CACHE_FOLDER", "YARN_GLOBAL_FOLDER", "BUN_INSTALL_CACHE_DIR", "GOPATH", "GOMODCACHE", "GOCACHE",
			"MAVEN_USER_HOME", "GRADLE_USER_HOME",
			"VCPKG_DEFAULT_BINARY_CACHE", "X_VCPKG_REGISTRIES_CACHE", "VCPKG_DOWNLOADS", "VCPKG_ROOT",
			"PLAYWRIGHT_BROWSERS_PATH", "INIT_CWD",
		]) vi.stubEnv(name, "");
		resetToolStoragePlanCache();
		const tools = createSandboxTools({
			cwd: workspace,
			permission: createPermissionState(),
			platform: "win32",
			selected: { runner: "windows-acl", enforcement: "partial" },
			hooks: { windowsAclRung: () => ({ node: process.execPath, runner: RUNNER }) },
			// The real module with an injected base dir: the suite must not touch the
			// user's real %TEMP%\pi-sandbox base (spec 2026-12-02 §3).
			sessionTemp: createSessionTemp({ _baseDir: join(root, "session-temp") }),
			getConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, toolStorage: enabled }),
		});
		if (tools.powershell === undefined) throw new Error("PowerShell tool was not assembled on win32");
		const ctx = {
			cwd: workspace,
			hasUI: false,
			sessionManager: { getSessionId: () => "tool-storage-e2e", getSessionFile: () => join(root, "session.jsonl") },
			ui: { select: vi.fn(async () => undefined), input: vi.fn(async () => undefined), notify: vi.fn() },
		};
		const write = async (path: string) => tools.powershell!.execute(
			`tool-storage-${enabled}`,
			{ command: `try { Set-Content -LiteralPath ${psLiteral(path)} -Value ok -NoNewline -ErrorAction Stop } catch { exit 1 }` },
			undefined,
			undefined,
			ctx as never,
		);
		return { local, write };
	}

	it("tool storage: store and named locks are denied on windows-acl and never granted", { timeout: E2E_TIMEOUT }, async () => {
		const fixture = toolStoragePowerShell(true);
		const roots = [
			join(fixture.local, "pnpm", "store"),
			...["pnpm-store-operation-locks", "pnpm-dir-locks", "pnpm-verify-deps-install-locks", "pnpm-modules-swaps", "pnpm-wasm-sqlite"]
				.map((name) => join(fixture.local, name)),
		];
		for (const storage of roots) {
			// Keep the parent present so this is an ACL denial, not an ENOENT
			// classification gap.
			mkdirSync(storage, { recursive: true });
			const target = join(storage, "probe.txt");
			await fixture.write(target);
			expectHostFileNotCreated(target);
			// windows-acl grants no tool storage (spec §3), so the directory was never
			// touched: no capability ACE and no inherited Low label.
			const acl = icaclsText(storage);
			expect(acl, `${storage} must never carry a capability ACE`).not.toContain("S-1-4-");
			expect(acl, `${storage} must never carry a Low label`).not.toContain("Low Mandatory Level");
		}
	});

	it("tool storage: toolStorage=false keeps the same store write denied", { timeout: E2E_TIMEOUT }, async () => {
		const fixture = toolStoragePowerShell(false);
		const store = join(fixture.local, "pnpm", "store");
		// Keep the parent present so this is an ACL denial, not an ENOENT classification gap.
		mkdirSync(store, { recursive: true });
		const target = join(store, "denied.txt");
		await fixture.write(target);
		expectHostFileNotCreated(target);
	});

	it("accepts the documented parent-right deletion downgrade without weakening content-write checks", { timeout: E2E_TIMEOUT }, () => {
		// D7 deliberately removes the Low-label / Everyone-deny layer. Depending on
		// the host parent DACL, FILE_DELETE_CHILD may now authorize deletion outside
		// a grant root. Only this case's own fixture is ever exposed to that probe.
		const outsideDir = join(root, "outside-delete");
		mkdirSync(outsideDir);
		const victim = join(outsideDir, "victim.txt");
		writeFileSync(victim, "fixture-only", "utf8");
		const result = runConfined("workspace-write", nodeScript("require('node:fs').unlinkSync(process.argv[1])", [victim]));
		expect(classifyRunnerFailure(result.status, result.stderr, backendFor("windows-acl").failureRules)).toBeUndefined();
		if (result.status === 0) {
			expect(existsSync(victim), "a successful unlink must remove only the fixture victim").toBe(false);
		} else {
			expectDenied(result);
			expectDenialDialect(result);
			expect(readFileSync(victim, "utf8")).toBe("fixture-only");
		}
		// The independent outside-content-write case above remains mandatory: D7
		// accepts this delete downgrade, not arbitrary modification of file bytes.
	});

	it("allows reading a system file outside the workspace", { timeout: E2E_TIMEOUT }, () => {
		const systemFile = join(process.env.SystemRoot ?? "C:\\Windows", "win.ini");
		const result = runConfined(
			"workspace-write",
			nodeScript("process.stdout.write(String(require('node:fs').readFileSync(process.argv[1], 'utf8').length));", [
				systemFile,
			]),
		);
		expect(result.status, result.stderr).toBe(0);
		expect(Number(result.stdout)).toBeGreaterThan(0);
	});

	for (const mode of ["read-only", "workspace-write"] as const) {
		it(`allows writing the NUL device via \\\\.\\NUL in ${mode} mode`, { timeout: E2E_TIMEOUT }, () => {
			// NUL writability is an ENVIRONMENT PROPERTY of the device's DACL
			// (Everyone read/write/execute), not a capability grant: it holds in both
			// modes (design §7), regardless of which roots the token was granted. It
			// is reachable only through the device spellings — `\\.\NUL` here, `> NUL`
			// in the `cmd` case below. A bare relative `'NUL'` does NOT exercise it;
			// see the ordinary-file-name case further down.
			//
			// The device path is an ARGUMENT, not text embedded in the generated
			// source: embedding it adds an escaping level, and the previous
			// four-backslash literal silently lost one — the child parsed `\.NUL`,
			// which Windows reads as `C:\.NUL` (the current directory on C:) and
			// rejected with EPERM. `String.raw` keeps the spelling at one level and
			// `spawnSync` passes argv verbatim (no shell), so the child receives
			// exactly `\\.\NUL`.
			const result = runConfined(
				mode,
				nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x'); console.log('nul-ok');", [
					String.raw`\\.\NUL`,
				]),
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain("nul-ok");
		});
	}

	it("allows writing the NUL device via cmd's `> NUL` under workspace-write", { timeout: E2E_TIMEOUT }, () => {
		// The other documented spelling of the same device: cmd's builtin
		// redirection resolves NUL through the Win32 device-name mapping, so the
		// write lands on the device object (as in the two cases above), not on a
		// file in the child's cwd. Empty stdout proves the text went to the device.
		const result = runConfined("workspace-write", [process.env.ComSpec ?? "cmd.exe", "/c", "echo x > NUL"]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("");
	});

	it("treats a bare relative `NUL` as an ordinary file name governed by the workspace boundary", { timeout: E2E_TIMEOUT }, () => {
		// Pins the distinction the device cases above depend on: a bare relative
		// `'NUL'` is NOT the device. libuv builds NT paths and does not apply the
		// Win32 device-name mapping, so `writeFileSync('NUL', …)` resolves to a
		// real file named `NUL` in the CHILD'S CWD — and the sandbox then governs
		// it by the workspace boundary, exactly like any other file name. (This is
		// why a relative `'NUL'` failed on the real machine with EPERM in BOTH
		// modes: the cwd sat outside the granted roots — a directory-boundary
		// denial, not a device or mode denial.)
		const source = "require('node:fs').writeFileSync('NUL', 'x'); console.log('nul-ok');";
		// Inside the granted workspace: allowed, and the result is a real file.
		// The workspace ROOT is used directly (the same surface as the
		// workspace-write case above), so the write does not depend on the grant's
		// propagation to a pre-existing subdirectory.
		const allowed = runConfined("workspace-write", nodeScript(source), { cwd: workspace });
		expect(allowed.status, allowed.stderr).toBe(0);
		expect(allowed.stdout).toContain("nul-ok");
		const created = join(workspace, "NUL");
		expect(existsSync(created), `${created} must be a real file: a bare 'NUL' is not the device`).toBe(true);
		expect(readFileSync(created, "utf8")).toBe("x");
		// Outside the granted roots: denied — again the workspace boundary, not the
		// device's DACL (the device spelling succeeds under this very mode above).
		const outsideCwd = mkdtempSync(join(root, "relative-nul-outside-"));
		const denied = runConfined("workspace-write", nodeScript(source), { cwd: outsideCwd });
		expectDenied(denied);
		expectDenialDialect(denied);
		expectHostFileNotCreated(join(outsideCwd, "NUL"));
	});

	it("denies a workspace write under read-only", { timeout: E2E_TIMEOUT }, () => {
		const target = join(workspace, "read-only-denied.txt");
		const result = runConfined(
			"read-only",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x')", [target]),
		);
		expectDenied(result);
		expectDenialDialect(result);
		expectHostFileNotCreated(target);
	});

	// spec 2026-12-02 §2/§8: the granted temp root is a per-session directory
	// under %TEMP%, and the rest of %TEMP% stays read-only for the confined child.
	it("allows a write under the session temp dir and denies the rest of %TEMP%", { timeout: E2E_TIMEOUT }, () => {
		const hostTemp = makeRealTempFixture();
		const sessionTemp = join(hostTemp, "pi-sandbox", "e2e-session");
		mkdirSync(sessionTemp, { recursive: true });
		const inside = join(sessionTemp, "temp-written.txt");
		const allowed = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'ok')", [inside]),
			{ temp: canonicalPath(sessionTemp) },
		);
		expect(allowed.status, allowed.stderr).toBe(0);
		expect(readFileSync(inside, "utf8")).toBe("ok");
		// A sibling of the session temp dir, inside the same host temp tree: denied,
		// and nothing is created — the shared %TEMP% is no longer a granted root.
		const outside = join(hostTemp, "outside-session.txt");
		const denied = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x')", [outside]),
			{ temp: canonicalPath(sessionTemp) },
		);
		expectDenied(denied);
		expectDenialDialect(denied);
		expectHostFileNotCreated(outside);
	});

	it("mirrors the child's exit code (node process.exit(42))", { timeout: E2E_TIMEOUT }, () => {
		const result = runConfined("workspace-write", nodeScript("process.exit(42);"));
		expect(result.status, result.stderr).toBe(42);
	});

	it("mirrors a crashing child's full 32-bit status (0xC0000005)", { timeout: E2E_TIMEOUT }, () => {
		// A process that dies with STATUS_ACCESS_VIOLATION is observed by its
		// parent as exit code 0xC0000005. `ExitProcess` reproduces that exact
		// termination status deterministically (no WER dialog, no dump file).
		// Win32 exit codes are unsigned DWORDs: Node surfaces 0xC0000005 as the
		// unsigned 3221225477; -1073741819 is the signed int32 spelling of the
		// same bits. Assert the value as observed (unsigned hex here).
		const koffiEntry = createRequire(import.meta.url).resolve("koffi");
		const crashScript = `require(${JSON.stringify(koffiEntry)}).load("kernel32.dll").func("void ExitProcess(int)")(-1073741819);`;
		const result = runConfined("workspace-write", nodeScript(crashScript));
		expect(result.status, result.stderr).toBe(0xc0000005);
	});

	it("fails with exit 127 and the windows-acl-run signature when a root is missing", { timeout: E2E_TIMEOUT }, () => {
		const missingTempRoot = join(root, "missing-temp-root");
		const result = runConfined("workspace-write", nodeScript("process.exit(0);"), { temp: missingTempRoot });
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		const lines = result.stderr.split(/\r?\n/u).filter((line) => line.length > 0);
		expect(lines).toHaveLength(1);
		expect(lines[0].startsWith(RUNNER_SIGNATURE)).toBe(true);
		// The TS classifier must read exactly this line as a runner failure —
		// the command never ran — and never as a denial.
		expect(classifyRunnerFailure(result.status, result.stderr, backendFor("windows-acl").failureRules)).toBe(lines[0]);
		expect(classifyDenial(result.status, result.stderr, backendFor("windows-acl").denialSignatures)).toBe(false);
	});

	it("classifies a Win32-backed runner failure as a runner failure, not a denial", { timeout: E2E_TIMEOUT }, () => {
		// A directory as the wrapped command: both roots pass `requireDirectory`,
		// then CreateProcessAsUserW fails with ERROR_ACCESS_DENIED (5) — a real
		// Win32 API failure, not argv validation. The API name and code are not
		// localized; on an English host the FormatMessageW text is "Access is
		// denied.", itself a denial dialect — the overlap this case guards.
		const directoryAsCommand = mkdtempSync(join(root, "not-an-executable-"));
		const result = runConfined("workspace-write", [directoryAsCommand]);
		expect(result.status).toBe(127);
		expect(result.stdout).toBe("");
		const lines = result.stderr.split(/\r?\n/u).filter((line) => line.length > 0);
		expect(lines).toHaveLength(1);
		expect(lines[0].startsWith(RUNNER_SIGNATURE)).toBe(true);
		expect(lines[0]).toContain("Win32 CreateProcessAsUserW failed (5)");
		// The command never ran. Production checks runner failures before
		// denials; `expectDenied` must refuse this even though the text carries a
		// dialect on an English host. The forged companion case in the
		// all-platform describe pins that overlap independently of the locale.
		expect(classifyRunnerFailure(result.status, result.stderr, backendFor("windows-acl").failureRules)).toBe(lines[0]);
		expect(() => expectDenied(result)).toThrowError(/runner failure is never a denial/u);
	});

	it("grants exactly the fence's writableRoots('workspace-write', workspace, sessionTemp)", { timeout: E2E_TIMEOUT }, () => {
		// The session temp dir lives where production puts it: under the real %TEMP%.
		const sessionTemp = join(makeRealTempFixture(), "pi-sandbox", "e2e-agreement");
		mkdirSync(sessionTemp, { recursive: true });
		const expected = writableRoots("workspace-write", workspace, canonicalPath(sessionTemp));
		// The production seam (backends/windows-acl.ts windowsAclRunnerArgv) is the construction
		// under test: --workspace is the canonical workspace and --temp is the
		// canonical session temp root.
		const seamArgv = windowsAclRunnerArgv(
			{ mode: "workspace-write", workspaceRoot: canonicalPath(workspace), tempRoot: canonicalPath(sessionTemp) },
			{ node: process.execPath, runner: RUNNER },
		);
		const seamWorkspace = seamArgv[seamArgv.indexOf("--workspace") + 1];
		const seamTemp = seamArgv[seamArgv.indexOf("--temp") + 1];
		// Compare effective (canonical) roots, never the raw argv spelling.
		expect(new Set([canonicalPath(seamWorkspace), canonicalPath(seamTemp)])).toEqual(new Set(expected));

		// Effective proof: every expected root accepts a write from the confined
		// child (the workspace target is outside the granted temp; the temp target
		// is outside the workspace and inside the granted session temp dir).
		const tempTarget = join(sessionTemp, "agreement-temp-written.txt");
		for (const target of [join(workspace, "agreement-ws-written.txt"), tempTarget]) {
			const result = runConfined(
				"workspace-write",
				nodeScript("require('node:fs').writeFileSync(process.argv[1], 'ok')", [target]),
				{ temp: seamTemp },
			);
			expect(result.status, `${target}: ${result.stderr}`).toBe(0);
			expect(readFileSync(target, "utf8")).toBe("ok");
		}
		// ...and a path outside all of them is denied. `root` is the closest
		// possible outside path (the fixture parent of the workspace) and, unlike
		// C:\Windows\Temp, it is writable by the unconfined host even when the
		// suite runs elevated: the denial can only come from the sandbox.
		const outside = join(root, "agreement-outside.txt");
		const denied = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x')", [outside]),
			{ temp: seamTemp },
		);
		expectDenied(denied);
		expectDenialDialect(denied);
		expectHostFileNotCreated(outside);
	});

	it("allows piped-stdio and ignore-stdio grandchildren with the Medium token", { timeout: E2E_TIMEOUT }, () => {
		const probe = join(workspace, "piped-stdio-probe.cjs");
		writeFileSync(probe, GRANDCHILD_PROBE, "utf8");
		const result = runConfined("workspace-write", [process.execPath, probe]);
		expect(result.status, result.stderr).toBe(0);
		const line = result.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
		const report = JSON.parse(line) as {
			pipedStatus: number | null;
			pipedErrorCode: string | null;
			ignoredStatus: number | null;
			ignoredErrorCode: string | null;
		};
		// ignore-stdio creates no pipe and must always succeed.
		expect(report.ignoredErrorCode, `ignore-stdio grandchild failed: ${line}`).toBeNull();
		expect(report.ignoredStatus).toBe(0);
		// libuv creates the server end of stdio pipes with a fixed security
		// descriptor that ignores the token default DACL. Until the upstream
		// fix (libuv#5467) reaches Node, piped stdio is expected to fail with
		// EPERM under this restricted token. Accept only full success or that
		// exact known limitation; every other result fails.
		// https://github.com/libuv/libuv/issues/5464
		if (report.pipedStatus === 0) {
			expect(report.pipedErrorCode, `piped-stdio grandchild failed: ${line}`).toBeNull();
		} else {
			expect(report.pipedStatus, `unexpected piped-stdio status: ${line}`).toBeNull();
			expect(report.pipedErrorCode, `unexpected piped-stdio error: ${line}`).toBe("EPERM");
		}
	});
});
