// pi-sandbox/tests/unit/e2e-guards.test.ts
/**
 * All-platform guards that used to live at the bottom of `tests/win32/e2e.test.ts`.
 *
 * Both describes are pure TypeScript-layer assertions on injected inputs, so
 * they must run on every host: the Windows-only e2e file can only carry the
 * half that needs the real Win32 API.
 *
 *  - The denial guard pins the overlap a real Win32 failure produces on an
 *    English host: `windows-acl-run: Win32 CreateProcessAsUserW failed (5):
 *    Access is denied.` carries a denial dialect while being a runner failure.
 *  - `assertShellAllowed` is a pure function of the injected platform, and the
 *    refusal contract (fail-closed, powershell-only guidance) is part of spec
 *    §10.2.
 */
import { describe, expect, it } from "vitest";
import { assertShellAllowed, classifyRunnerFailure } from "../../src/confine";
import { backendFor } from "../../src/backends";
import { UnsupportedWindowsShellError, hostFor } from "../../src/host";

const RUNNER_SIGNATURE = "windows-acl-run: ";

interface ConfinedResult {
	status: number | null;
	stdout: string;
	stderr: string;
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
 * part of spec §10.2. Kept here rather than only in tests/unit/confine.test.ts so the
 * §10.2 mapping is complete in one file.
 */
describe("windows-acl bash refusal (TypeScript layer, all platforms)", () => {
	it("refuses bash in both win32 confined modes with powershell-only guidance", () => {
		expect(() => assertShellAllowed("bash", hostFor("win32"), "workspace-write")).toThrowError(UnsupportedWindowsShellError);
		expect(() => assertShellAllowed("bash", hostFor("win32"), "read-only")).toThrowError(UnsupportedWindowsShellError);
		let message = "";
		try {
			assertShellAllowed("bash", hostFor("win32"), "workspace-write");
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
		expect(() => assertShellAllowed("bash", hostFor("win32"), "danger-full-access")).not.toThrow();
		expect(() => assertShellAllowed("bash", hostFor("linux"), "workspace-write")).not.toThrow();
		expect(() => assertShellAllowed("powershell", hostFor("win32"), "workspace-write")).not.toThrow();
	});
});
