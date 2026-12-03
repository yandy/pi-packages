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
 *  - The `bash` refusal is a pure TypeScript-layer assertion, so it runs on
 *    every platform. It intentionally duplicates the focused assertions in
 *    `tests/confine.test.ts`: this file is the one place that maps spec §10.2
 *    to test cases, and a reader must not have to hunt for it.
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
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertShellAllowed,
	classifyDenial,
	classifyRunnerFailure,
	DENIAL_SIGNATURES,
	RUNNER_FAILURE_RULES,
	UnsupportedWindowsShellError,
} from "../../src/confine";
import { canonicalPath, writableRoots } from "../../src/policy";
import { windowsAclRunnerArgv } from "../../src/runners";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import { createPermissionState } from "../../src/permission";
import { createSandboxTools } from "../../src/tools";
import { createSessionTemp } from "../../src/session-temp";
import { resetToolStoragePlanCache } from "../../src/tool-storage/detect";
import { resetToolStorageWarnings } from "../../src/tool-storage/materialize";

const RUNNER = fileURLToPath(new URL("../../src/win32/runner.js", import.meta.url));
const RELEASE = fileURLToPath(new URL("../../src/win32/release.js", import.meta.url));
const RUNNER_SIGNATURE = "windows-acl-run: ";

/**
 * A grant eagerly propagates the inheritable ACEs/label over the granted tree
 * (design §4.7), which can take seconds on a large tree; later invocations hit
 * the exact-match skip. Every case gets a generous budget so that the first
 * propagation is not misread as a hang.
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
	const fatal = classifyRunnerFailure(result.status, result.stderr, RUNNER_FAILURE_RULES["windows-acl"]);
	expect(
		fatal,
		`runner failed before the command ran — a runner failure is never a denial; output:\n${denialText(result)}`,
	).toBeUndefined();
}

/** First denial dialect present in `stderr` — the stream production classifies. */
function matchedDenialSignature(result: ConfinedResult): string | undefined {
	const lower = result.stderr.toLowerCase();
	return DENIAL_SIGNATURES["windows-acl"].find((signature) => lower.includes(signature));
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
 * The two label renderings spec §4 distinguishes. The exemption writes exactly
 * one EXPLICIT, non-inheritable Medium ACE — `(NW)` and no inheritance flag —
 * while an ordinary entry inherits the grant's Low ACE, and `icacls` marks an
 * inherited ACE with `(I)`. Pinning the whole line (not a substring) is what
 * separates "exempt" from "explicit Medium next to an inherited Low" and from
 * a duplicated Medium ACE.
 */
const EXPLICIT_MEDIUM_LABEL = String.raw`Mandatory Label\Medium Mandatory Level:(NW)`;
const INHERITED_LOW_LABEL = String.raw`Mandatory Label\Low Mandatory Level:(I)(NW)`;

/**
 * Assert the spec §4 image SACL shape on one path: EXACTLY one label ACE, and
 * that ACE is the explicit non-inheritable Medium one. An image that also
 * inherited Low, or that carries the Medium ACE twice, is a different SACL —
 * array equality rejects both, a substring search would not.
 */
function expectExemptImageLabel(path: string): void {
	const lines = labelLines(icaclsText(path));
	expect(lines, `${path} must carry exactly one label ACE, the explicit Medium one`).toEqual([EXPLICIT_MEDIUM_LABEL]);
	expect(lines.join("\n"), `${path} must not keep any Low label`).not.toContain("Low Mandatory Level");
}

/**
 * Assert an ordinary entry carries EXACTLY the one inherited Low ACE — an
 * unlabeled entry, an explicit Low, or an extra label is not the grant's
 * ordinary result.
 */
function expectInheritedLowLabel(path: string, what: string): void {
	expect(labelLines(icaclsText(path)), `${what} (${path}) must carry exactly the inherited Low label`).toEqual([
		INHERITED_LOW_LABEL,
	]);
}

/**
 * Whether THIS (Medium integrity) process can open `dir` for FILE_ALL_ACCESS.
 * The inherited Everyone (CI)(DENY)(S,DC) ACE removes FILE_DELETE_CHILD, which
 * FILE_ALL_ACCESS includes, so this full open fails with ERROR_ACCESS_DENIED
 * (5); NO_WRITE_UP does not block a Medium subject from opening a Low object.
 * Once release removes the inherited deny the open succeeds.
 * Bound directly through koffi — the two calls this probe needs, nothing else —
 * because the e2e file must not import the win32 modules by path.
 */
function opensWithFullControl(dir: string): boolean {
	const kernel32 = createRequire(import.meta.url)("koffi").load("kernel32.dll");
	const createFileW = kernel32.func("__stdcall", "CreateFileW", "void*", [
		"str16",
		"uint32",
		"uint32",
		"void*",
		"uint32",
		"uint32",
		"void*",
	]);
	const closeHandle = kernel32.func("__stdcall", "CloseHandle", "int", ["void*"]);
	// FILE_ALL_ACCESS (STANDARD_RIGHTS_REQUIRED | SYNCHRONIZE | 0x1ff): the rights a
	// caller restoring security or editing the tree needs.
	const handle = createFileW(dir, 0x1f01ff, 7, null, 3, 0x02000000, null);
	const opened =
		handle !== null && handle !== undefined && handle !== 0n && handle !== -1n && handle !== 0xffffffffffffffffn;
	if (opened) closeHandle(handle);
	return opened;
}

/**
 * Grandchild probe run inside the confined child: one spawn with `stdio:'pipe'`
 * (creates anonymous pipes — the documented §4.6/§7 EPERM boundary) and one
 * with `stdio:'ignore'` (no pipe — must still work). The probe reports the raw
 * outcome; the test asserts the outcome, not Node's errno spelling.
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

// Fixtures are inside the Windows-only describe: the non-Windows bash-refusal
// case below must not touch the filesystem.
let root = "";
let workspace = "";
/** The privately granted temp root; the workspace is disjoint from it. */
let grantedTemp = "";

describe.skipIf(process.platform !== "win32")("windows-acl end-to-end (real runner)", () => {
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

	it("extra writable dirs: the seam emits no --writable and the confined command is denied", { timeout: E2E_TIMEOUT }, () => {
		// The windows-acl seam grants no configured extra root (spec §3): a single
		// `--writable` would spread the Low label outside the workspace, so the argv
		// layer refuses to emit it and the confined command is simply denied.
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
		expect(seam, `the windows-acl seam must not emit a --writable root: ${seam.join(" ")}`).not.toContain("--writable");

		const target = join(extra, "denied.txt");
		const denied = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'x')", [target]),
		);
		expectDenied(denied);
		expectDenialDialect(denied);
		expectHostFileNotCreated(target);
		// The directory was never granted: no capability ACE and no Low label
		// reached it, so the denial above is the boundary, not a narrowed config.
		expect(icaclsText(extra), `${extra} must never carry a capability ACE`).not.toContain("S-1-4-");
	});

	it("keeps multi-hard-link images at Medium while the rest of the tree inherits Low", { timeout: E2E_TIMEOUT }, () => {
		// A multi-hard-link process image must stay Medium: the store side of the
		// hard link is the SAME file object, so lowering the workspace copy would
		// run that store copy at Low OUTSIDE the sandbox. The grant therefore labels
		// every such image explicitly Medium BEFORE it propagates its inheritable
		// Low one, and the explicit label survives.
		const store = join(root, "store");
		const bin = join(workspace, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		mkdirSync(store);
		copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), join(store, "tool.exe"));
		linkSync(join(store, "tool.exe"), join(bin, "tool.exe"));
		// A multi-hard-link file that is NOT an image: only images set a process's
		// integrity level, so it must inherit the ordinary Low label.
		writeFileSync(join(store, "shared.dat"), "shared");
		linkSync(join(store, "shared.dat"), join(bin, "shared.dat"));
		writeFileSync(join(bin, "plain.txt"), "plain");

		const image = join(bin, "tool.exe");
		const first = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(first.status, first.stderr).toBe(0);
		// Every candidate was exempted: the non-fatal line only appears when one
		// could not be labeled.
		expect(first.stderr, `no exemption should fail here:\n${first.stderr}`).not.toContain("windows-acl-label:");
		// The store side is the same file object seen through the other hard link, so
		// the exemption has to be visible through BOTH spellings.
		expectExemptImageLabel(image);
		expectExemptImageLabel(join(store, "tool.exe"));
		// Everything else inherits the grant's Low label — including the
		// multi-hard-link file that is not an image. The inherited Low ACE on a FILE
		// is `(I)(NW)` (no OI/CI: those are directory-inheritance flags).
		expectInheritedLowLabel(join(bin, "plain.txt"), "a plain file");
		expectInheritedLowLabel(join(bin, "shared.dat"), "a multi-link non-image");

		// Writing the Medium image from the Low child is denied by the label, not by
		// the DACL: the same directory accepts the neighbour write below.
		for (const operation of ["writeFileSync(process.argv[1], 'x')", "unlinkSync(process.argv[1])"]) {
			const denied = runConfined("workspace-write", nodeScript(`require('node:fs').${operation}`, [image]));
			expectDenied(denied);
			expectDenialDialect(denied);
		}
		expect(existsSync(image), `${image} must survive the denied unlink`).toBe(true);

		const neighbor = join(bin, "neighbor.txt");
		const allowed = runConfined(
			"workspace-write",
			nodeScript("require('node:fs').writeFileSync(process.argv[1], 'ok')", [neighbor]),
		);
		expect(allowed.status, allowed.stderr).toBe(0);
		expect(readFileSync(neighbor, "utf8")).toBe("ok");

		// A second run re-applies nothing (the exact triple already stands), so the
		// exemption walk does not run again and the image is still Medium.
		const second = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(second.status, second.stderr).toBe(0);
		expect(second.stderr, `a standing grant must not re-report exemptions:\n${second.stderr}`).not.toContain(
			"windows-acl-label:",
		);
		// The exact-skip path must leave the whole shape intact, not merely keep a
		// Medium substring: repeat the full label assertion for every entry.
		expectExemptImageLabel(image);
		expectExemptImageLabel(join(store, "tool.exe"));
		expectInheritedLowLabel(join(bin, "plain.txt"), "a plain file");
		expectInheritedLowLabel(join(bin, "shared.dat"), "a multi-link non-image");
	});

	it("release.js restores a granted root and refuses a directory that was never granted", { timeout: E2E_TIMEOUT }, () => {
		const child = join(workspace, "child");
		mkdirSync(child);
		writeFileSync(join(child, "file.txt"), "x");
		const granted = runConfined("workspace-write", nodeScript("process.exit(0);"));
		expect(granted.status, granted.stderr).toBe(0);
		expect(icaclsText(workspace)).toContain("S-1-4-");
		// FILE_ALL_ACCESS includes FILE_DELETE_CHILD, which the inherited
		// Everyone (CI)(DENY)(S,DC) ACE removes until release.
		expect(opensWithFullControl(child), `${child} must not open for FILE_ALL_ACCESS while the inherited Everyone deny removes FILE_DELETE_CHILD`).toBe(
			false,
		);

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
		expect(opensWithFullControl(child), `${child} must open for FILE_ALL_ACCESS after the release`).toBe(true);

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

	/** `dialect: "localized"` cases carry OS/CLR message text; only `node` text is English on every locale. */
	const deleteOutsideCases: ReadonlyArray<{
		label: string;
		fileName: string;
		command: (victim: string) => string[];
		/** `cmd /c del` may leave ERRORLEVEL 0 even when the delete is denied. */
		failSetsExitCode: boolean;
		dialect: "node" | "localized";
	}> = [
		{
			label: "cmd /c del",
			fileName: "cmd-del.txt",
			command: (victim) => [process.env.ComSpec ?? "cmd.exe", "/c", "del", "/f", "/q", victim],
			failSetsExitCode: false,
			dialect: "localized",
		},
		{
			label: "powershell Remove-Item",
			fileName: "remove-item.txt",
			command: (victim) => [
				resolvePowerShell(),
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`Remove-Item -LiteralPath ${psLiteral(victim)} -Force`,
			],
			failSetsExitCode: true,
			dialect: "localized",
		},
		{
			label: "PowerShell [System.IO.File]::Delete",
			fileName: "dotnet-delete.txt",
			command: (victim) => [
				resolvePowerShell(),
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`[System.IO.File]::Delete(${psLiteral(victim)})`,
			],
			failSetsExitCode: true,
			dialect: "localized",
		},
		{
			label: "Node fs.unlinkSync",
			fileName: "node-unlink.txt",
			command: (victim) => nodeScript("require('node:fs').unlinkSync(process.argv[1])", [victim]),
			failSetsExitCode: true,
			dialect: "node",
		},
	];

	for (const { label, fileName, command, failSetsExitCode, dialect } of deleteOutsideCases) {
		it(`denies deleting a host file outside the workspace via ${label}`, { timeout: E2E_TIMEOUT }, () => {
			const outsideDir = join(root, "outside");
			mkdirSync(outsideDir, { recursive: true });
			const victim = join(outsideDir, fileName);
			writeFileSync(victim, "must-survive", "utf8");
			const result = runConfined("workspace-write", command(victim));
			// Primary, locale-independent evidence: the child failed where the
			// command sets an exit code, and the host file survived. The denial is
			// a real access denial, not a "deleted then restored" path.
			expectDenied(result, { requireNonZeroExit: failSetsExitCode });
			expect(readFileSync(victim, "utf8")).toBe("must-survive");
			// The dialect is required only where the text is Node's own (English on
			// every locale). `cmd`/PowerShell/.NET localize theirs: on a localized
			// Windows a missing dialect is an expected deviation (checklist §0/§7),
			// not a confinement failure — the host file above still proves the
			// boundary.
			if (dialect === "node") expectDenialDialect(result);
		});
	}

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
		expect(classifyRunnerFailure(result.status, result.stderr, RUNNER_FAILURE_RULES["windows-acl"])).toBe(lines[0]);
		expect(classifyDenial(result.status, result.stderr, DENIAL_SIGNATURES["windows-acl"])).toBe(false);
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
		expect(classifyRunnerFailure(result.status, result.stderr, RUNNER_FAILURE_RULES["windows-acl"])).toBe(lines[0]);
		expect(() => expectDenied(result)).toThrowError(/runner failure is never a denial/u);
	});

	it("grants exactly the fence's writableRoots('workspace-write', workspace, sessionTemp)", { timeout: E2E_TIMEOUT }, () => {
		// The session temp dir lives where production puts it: under the real %TEMP%.
		const sessionTemp = join(makeRealTempFixture(), "pi-sandbox", "e2e-agreement");
		mkdirSync(sessionTemp, { recursive: true });
		const expected = writableRoots("workspace-write", workspace, canonicalPath(sessionTemp));
		// The production seam (runners.ts windowsAclRunnerArgv) is the construction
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

	it("denies a piped-stdio grandchild while ignore-stdio still spawns", { timeout: E2E_TIMEOUT }, () => {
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
		// Documented `EPERM` boundary (design §4.6/§7): a grandchild with
		// `stdio:'pipe'` cannot create its anonymous pipes under the restricted
		// token. Node's errno spelling may vary, so assert the outcome — the
		// piped spawn did not succeed — not the error string.
		const pipedSpawned = report.pipedStatus === 0 && report.pipedErrorCode === null;
		expect(pipedSpawned, `piped-stdio grandchild unexpectedly spawned: ${line}`).toBe(false);
		expect(report.pipedErrorCode, `no error reported for the piped spawn: ${line}`).not.toBeNull();
		// Control: with `stdio:'ignore'` there is no pipe to create, so the
		// grandchild must also prove the boundary is the pipe, not a broken spawn.
		expect(report.ignoredErrorCode, `ignore-stdio grandchild failed: ${line}`).toBeNull();
		expect(report.ignoredStatus).toBe(0);
	});
});

/**
 * Runs everywhere: guards the assertion helper itself. The Windows-only case
 * proves the overlap with a real Win32 failure; this forged one pins it on
 * every platform and on hosts whose messages are localized (where the real
 * failure's text carries no dialect at all).
 */
describe("windows-acl denial assertion guard (all platforms)", () => {
	it("refuses a runner failure whose Win32 message carries a denial dialect", () => {
		const forged: ConfinedResult = {
			status: 127,
			stdout: "",
			stderr: `${RUNNER_SIGNATURE}Win32 CreateProcessAsUserW failed (5): Access is denied. [command: C:\\nope, cwd: C:\\nope]\n`,
		};
		expect(() => expectDenied(forged)).toThrowError(/runner failure is never a denial/u);
	});
});

/**
 * Runs everywhere: `assertShellAllowed` is a pure function of the injected
 * platform, and the refusal contract (fail-closed, powershell-only guidance) is
 * part of spec §10.2. Kept here rather than only in tests/confine.test.ts so the
 * §10.2 mapping is complete in one file.
 */
describe("windows-acl bash refusal (TypeScript layer, all platforms)", () => {
	it("refuses bash in both win32 confined modes with powershell-only guidance", () => {
		expect(() => assertShellAllowed("bash", "win32", "workspace-write")).toThrowError(UnsupportedWindowsShellError);
		expect(() => assertShellAllowed("bash", "win32", "read-only")).toThrowError(UnsupportedWindowsShellError);
		let message = "";
		try {
			assertShellAllowed("bash", "win32", "workspace-write");
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("powershell tool only");
		expect(message).toContain("the command was NOT executed");
		expect(message).toContain(
			"pi-sandbox confines Windows commands through the powershell tool only; use the powershell tool instead of bash — the command was NOT executed.",
		);
		expect(message).not.toContain("-bash");
		expect(message).not.toContain("defaultTools");
		// danger-full-access is the documented escape hatch; other platforms and
		// the powershell shell are unaffected.
		expect(() => assertShellAllowed("bash", "win32", "danger-full-access")).not.toThrow();
		expect(() => assertShellAllowed("bash", "linux", "workspace-write")).not.toThrow();
		expect(() => assertShellAllowed("powershell", "win32", "workspace-write")).not.toThrow();
	});
});
