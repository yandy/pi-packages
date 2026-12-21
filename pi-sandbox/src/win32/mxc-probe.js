// @ts-check
/**
 * Standalone MXC host/request capability probe.
 *
 * With no arguments this performs the host probe. With --request it reads one
 * JSON ContainerRequest from stdin and probes that request; request data is
 * never placed on the command line or in a temporary file.
 *
 * The TypeScript selection seam and MXC runner spawn this file with the
 * resolved node executable and parse exactly one stdout JSON line. Import and native probe
 * failures are reported as an unavailable verdict with exit code 0 so the
 * caller can fall through to windows-acl; a non-zero exit is reserved for a
 * helper that could not report at all (for example, node failing to start).
 *
 * Plain ESM JavaScript on purpose: published extensions run these helpers
 * directly from node_modules, where Node does not strip TypeScript.
 * @module
 */

export {};

/**
 * Keep diagnostics to a single bounded line and never serialise an error
 * object: SDK error fields can carry native `details` that must not reach the
 * selection output.
 * @param {unknown} value
 * @returns {string}
 */
function safeDetail(value) {
	const message = value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
	return message.replace(/\s+/gu, " ").trim().slice(0, 300) || "unknown MXC probe failure";
}

/**
 * @param {{ available: boolean, tier?: string, denyPaths?: boolean, detail?: string }} verdict
 * @returns {void}
 */
function emit(verdict) {
	process.stdout.write(`${JSON.stringify(verdict)}\n`);
}

/** @param {unknown} report */
function emitReport(report) {
	if (report === null || typeof report !== "object") {
		emit({ available: false, detail: "MXC probe returned no report" });
		return;
	}
	const value = /** @type {{tier?: string, error?: unknown, probes?: {baseContainerSupportsDenyPaths?: boolean}}} */ (report);
	const denyPaths = value.probes?.baseContainerSupportsDenyPaths === true;
	if (value.error !== undefined) {
		emit({ available: false, tier: value.tier, denyPaths, detail: safeDetail(value.error) });
	} else {
		emit({ available: true, tier: value.tier, denyPaths });
	}
}

/** Read the request only from stdin, bounding neither the policy nor its environment by argv limits. */
async function readRequest() {
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) input += String(chunk);
	return JSON.parse(input);
}

try {
	const { probe } = await import("@microsoft/mxc-sdk/v1");
	if (process.argv.length === 3 && process.argv[2] === "--request") {
		emitReport(probe(await readRequest()));
	} else {
		// Preserve the host-selection probe's existing behavior and output shape.
		emitReport(probe());
	}
} catch (error) {
	emit({ available: false, detail: safeDetail(error) });
}
