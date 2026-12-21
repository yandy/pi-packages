// @ts-check

import path from "node:path";
import { fileURLToPath } from "node:url";

export const STARTUP_FAILURE_EXIT = 127;
export const RESULT_UNKNOWN_EXIT = 125;

/** Only an error message crosses the diagnostic boundary; native detail objects never do. @param {unknown} value */
export function safeDetail(value) {
	const message = value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
	return message.replace(/\s+/gu, " ").trim().slice(0, 500) || "unknown MXC helper failure";
}

/** @param {{ write: (chunk: string) => unknown }} stream @param {string} line */
export function writeLine(stream, line) {
	try {
		stream.write(line);
	} catch {
		// A closed diagnostic stream must not change a fail-closed exit into success.
	}
}

/** @param {string} moduleUrl */
export function isEntryPoint(moduleUrl) {
	const entry = process.argv[1];
	return entry !== undefined && path.resolve(entry) === fileURLToPath(moduleUrl);
}

/**
 * Shared standalone entry wrapper. The main functions own their normal error
 * protocol; this final catch is bounded and fail-closed for unexpected failures.
 * @param {(argv: string[]) => Promise<number>} main
 * @param {string} signature
 */
export function runHelperCli(main, signature) {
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
