// @ts-check

export const STARTUP_FAILURE_EXIT = 127;
export const RESULT_UNKNOWN_EXIT = 125;

/** @param {string} message */
function stripDiagnosticControls(message) {
	return Array.from(message, (char) => {
		const code = char.codePointAt(0) ?? 0;
		return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : char;
	}).join("");
}

/** Normalize one diagnostic line and bound it without inventing fallback text. @param {string} message */
function normalizeDiagnosticDetail(message) {
	return stripDiagnosticControls(message).replace(/\s+/gu, " ").trim().slice(0, 500);
}

/** Only an error message crosses the diagnostic boundary; native detail objects never do. @param {unknown} value */
export function safeDetail(value) {
	const message = value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
	return normalizeDiagnosticDetail(message) || "unknown MXC helper failure";
}

/** Informational diagnostics accept only non-empty strings; empty/control-only text is omitted. @param {unknown} value */
export function safeInfoDetail(value) {
	if (typeof value !== "string") return undefined;
	return normalizeDiagnosticDetail(value) || undefined;
}

/** @param {{ write: (chunk: string) => unknown }} stream @param {string} line */
export function writeLine(stream, line) {
	try {
		stream.write(line);
	} catch {
		// A closed diagnostic stream must not change a fail-closed exit into success.
	}
}

/**
 * Shared standalone entry wrapper. The main functions own their normal error
 * protocol; this final catch is bounded and fail-closed for unexpected failures.
 * @param {(argv: string[]) => Promise<number>} main
 * @param {string} signature
 */
export function runHelperCli(main, signature) {
	// Node may exit while the returned promise is unsettled and no handles remain.
	process.exitCode = STARTUP_FAILURE_EXIT;
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			writeLine(process.stderr, `${signature}: ${safeDetail(error)}\n`);
			process.exitCode = STARTUP_FAILURE_EXIT;
		},
	);
}
