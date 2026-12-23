// @ts-check

import { spawnSync } from "node:child_process";
import { safeDetail } from "./cli.js";

const MAX_PROBE_OUTPUT = 64 * 1024;
const MAX_PROBE_WARNINGS = 5;

/**
 * @typedef {import("../backends/types.js").Backend} Backend
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} ContainerRequest
 * @typedef {typeof import("@microsoft/mxc-sdk/v1")} MxcSdk
 * @typedef {{ usable: boolean, detail?: string, warnings?: string[] }} ProbeVerdict
 * @typedef {{ node: string, probe: string }} ProbeRuntime
 * @typedef {object} MxcProbeDeps
 * @property {() => Promise<MxcSdk>} [importSdk]
 * @property {{ write: (chunk: string) => unknown }} [stdout]
 * @property {string} [input]
 */

/**
 * SDK diagnostics cross the boundary only as non-empty strings. Native reason
 * objects, error `details`, requests and environments are intentionally rejected.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function safeProbeDetail(value) {
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	const detail = safeDetail(value);
	// safeDetail uses this fixed fallback for control-only/empty strings. Do not
	// replace a legitimate SDK string that happens to equal the fallback.
	if (detail === "unknown MXC helper failure" && value.trim() !== detail) return undefined;
	return detail;
}

/**
 * Dedupe after control stripping and bounding, and accept at most five strings.
 * @param {unknown} values
 * @returns {string[] | undefined}
 */
export function boundedProbeWarnings(values) {
	if (!Array.isArray(values)) return undefined;
	/** @type {Set<string>} */
	const seen = new Set();
	/** @type {string[]} */
	const warnings = [];
	for (const value of values) {
		const warning = safeProbeDetail(value);
		if (warning === undefined || seen.has(warning)) continue;
		seen.add(warning);
		warnings.push(warning);
		if (warnings.length === MAX_PROBE_WARNINGS) break;
	}
	return warnings.length > 0 ? warnings : undefined;
}

/**
 * @param {string} detail
 * @param {string[]} [warnings]
 * @returns {ProbeVerdict}
 */
function unavailable(detail, warnings) {
	return {
		usable: false,
		detail: safeProbeDetail(detail) ?? "MXC probe reported unavailable",
		...(warnings !== undefined && warnings.length > 0 ? { warnings } : {}),
	};
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Explain a negative verdict when the helper did not supply a concrete reason.
 * @param {Record<string, unknown>} parsed
 * @param {Backend} backend
 * @param {boolean} request
 * @returns {string}
 */
function unavailableFactDetail(parsed, backend, request) {
	if (!request && parsed.platformSupported !== true) return "MXC platform support is unavailable";
	if (!request && parsed.backendAvailable !== true) return `${backend} MXC backend is unavailable`;
	if (backend === "processcontainer" && parsed.tier !== "base-container") {
		return "ProcessContainer probe did not confirm base-container tier support";
	}
	if (backend === "processcontainer" && parsed.denyPaths !== true) {
		return "ProcessContainer probe did not confirm base-container deny-path support";
	}
	if (!request && backend === "bubblewrap" && parsed.network !== true) {
		return "Bubblewrap probe did not confirm its egress network toolchain";
	}
	return `MXC probe reported ${backend} unavailable`;
}

/**
 * Parse exactly one bounded JSON line. Windows tier/deny facts are applied only
 * to ProcessContainer; POSIX availability comes from SDK platform-support facts.
 * @param {string} stdout
 * @param {Backend} backend
 * @param {boolean} [request]
 * @returns {ProbeVerdict}
 */
export function parseMxcProbeOutput(stdout, backend, request = false) {
	const text = stdout.trim();
	if (text.length === 0) return unavailable("MXC probe produced no output");
	if (text.length > MAX_PROBE_OUTPUT) return unavailable("MXC probe output exceeded the safety bound");
	if (/[\r\n]/u.test(text)) return unavailable("MXC probe output was not exactly one JSON line");
	/** @type {unknown} */
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return unavailable("MXC probe output is not valid JSON");
	}
	if (!isRecord(parsed)) return unavailable("MXC probe output is not a JSON object");
	const warnings = boundedProbeWarnings(parsed.warnings);
	const reportedDetail = safeProbeDetail(parsed.detail);
	const reportedError = safeProbeDetail(parsed.error);
	if (parsed.available !== true) {
		return unavailable(
			reportedDetail ?? reportedError ?? unavailableFactDetail(parsed, backend, request),
			warnings,
		);
	}
	if (parsed.backend !== backend) {
		return unavailable(reportedDetail ?? "MXC probe reported a contradictory backend", warnings);
	}
	if (parsed.error !== undefined && parsed.error !== null) {
		return unavailable(reportedError ?? reportedDetail ?? "MXC probe reported an error", warnings);
	}
	if ((parsed.request === true) !== request || (parsed.request !== undefined && typeof parsed.request !== "boolean")) {
		return unavailable("MXC probe confused host and request verdicts", warnings);
	}
	if (!request && (parsed.platformSupported !== true || parsed.backendAvailable !== true)) {
		return unavailable(
			reportedDetail ?? unavailableFactDetail(parsed, backend, request),
			warnings,
		);
	}
	if (backend === "processcontainer") {
		if (parsed.tier !== "base-container" || parsed.denyPaths !== true) {
			return unavailable(
				reportedDetail ?? unavailableFactDetail(parsed, backend, request),
				warnings,
			);
		}
	}
	if (backend === "bubblewrap" && parsed.network !== true) {
		return unavailable(
			reportedDetail ?? "Bubblewrap probe did not confirm its egress network toolchain",
			warnings,
		);
	}
	return {
		usable: true,
		...(reportedDetail === undefined ? {} : { detail: reportedDetail }),
		...(warnings !== undefined ? { warnings } : {}),
	};
}

/** @param {unknown} value @returns {value is Backend} */
function isBackend(value) {
	return value === "processcontainer" || value === "bubblewrap" || value === "seatbelt";
}

/** @param {string[]} argv */
function parseProbeArgs(argv) {
	/** @type {Backend | undefined} */
	let backend;
	let request = false;
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === "--request") {
			if (request) throw new Error("duplicate --request");
			request = true;
			continue;
		}
		if (token !== "--backend") throw new Error(`unknown probe argument: ${String(token)}`);
		if (backend !== undefined) throw new Error("duplicate --backend");
		const value = argv[++index];
		if (value === undefined || !isBackend(value)) throw new Error("--backend requires a supported backend");
		backend = value;
	}
	if (backend === undefined) throw new Error("missing --backend");
	if (request && backend !== "processcontainer") throw new Error("request probe is supported only for ProcessContainer");
	return { backend, request };
}

/** @param {Record<string, unknown>} target @param {string} key @param {boolean} value */
function setBoolean(target, key, value) {
	target[key] = value;
}

/** @param {unknown} value */
function safeTier(value) {
	return value === "base-container" || value === "appcontainer-bfs" || value === "appcontainer-dacl"
		? value
		: undefined;
}

/**
 * @param {{ error?: unknown }} report
 * @param {string | undefined} tier
 * @param {boolean} denyPaths
 * @param {"host" | "request"} kind
 * @returns {string | undefined}
 */
function processContainerUnavailableDetail(report, tier, denyPaths, kind) {
	if (report.error != null) {
		return safeProbeDetail(report.error) ?? `ProcessContainer ${kind} probe reported an error`;
	}
	if (tier !== "base-container") {
		return tier === undefined
			? `ProcessContainer ${kind} probe could not determine the isolation tier; base-container is required`
			: `ProcessContainer ${kind} probe selected isolation tier ${tier}; base-container is required`;
	}
	if (!denyPaths) return `ProcessContainer ${kind} probe did not confirm base-container deny-path support`;
	return undefined;
}

/**
 * Project SDK support into safe primitive facts. No native report, warning,
 * reason object, request or environment is serialized.
 * @param {Backend} backend
 * @param {MxcSdk} sdk
 */
function hostVerdict(backend, sdk) {
	const support = sdk.getPlatformSupport();
	const platformSupported = support.isSupported === true;
	const methods = Array.isArray(support.availableMethods) ? support.availableMethods : [];
	const unavailableReasons = isRecord(support.unavailableReasons) ? support.unavailableReasons : {};
	const backendAvailable = methods.includes(backend) && !Object.hasOwn(unavailableReasons, backend);
	/** @type {Record<string, unknown>} */
	const verdict = { backend, request: false };
	setBoolean(verdict, "platformSupported", platformSupported);
	setBoolean(verdict, "backendAvailable", backendAvailable);
	/** @type {unknown[]} */
	const warningValues = [...(Array.isArray(support.isolationWarnings) ? support.isolationWarnings : [])];
	/** @type {string | undefined} */
	let detail;
	if (!platformSupported) {
		detail = safeProbeDetail(support.reason) ?? "MXC platform support is unavailable";
	} else if (!backendAvailable) {
		detail =
			safeProbeDetail(unavailableReasons[backend]) ??
			safeProbeDetail(support.reason) ??
			`${backend} MXC backend is unavailable`;
	}
	let available = platformSupported && backendAvailable;
	if (backend === "processcontainer") {
		const report = available ? sdk.probe() : undefined;
		const reportTier = safeTier(report?.tier);
		const supportTier = safeTier(support.isolationTier);
		const tier = supportTier === "base-container" && reportTier === "base-container"
			? "base-container"
			: reportTier ?? supportTier;
		const denyPaths = report?.probes?.baseContainerSupportsDenyPaths === true;
		verdict.tier = tier;
		verdict.denyPaths = denyPaths;
		if (report !== undefined) {
			detail = processContainerUnavailableDetail(report, tier, denyPaths, "host") ?? detail;
			if (Array.isArray(report.warnings)) warningValues.push(...report.warnings);
		}
		available = available && tier === "base-container" && denyPaths && report?.error == null;
	} else if (backend === "bubblewrap") {
		const networkSupport = support.bubblewrapNetwork;
		const network = networkSupport?.proxyEnforcement === "supported";
		verdict.network = network;
		if (Array.isArray(networkSupport?.warnings)) warningValues.push(...networkSupport.warnings);
		if (available && !network) {
			const reason = (boundedProbeWarnings(networkSupport?.warnings) ?? []).join("; ");
			detail =
				reason.length > 0
					? `Bubblewrap egress network toolchain is unavailable: ${reason}`
					: "Bubblewrap egress network toolchain is unavailable";
		}
		available = available && network;
	}
	if (!available && detail === undefined) detail = `${backend} MXC backend is unavailable`;
	const boundedDetail = detail === undefined ? undefined : safeProbeDetail(detail);
	if (boundedDetail !== undefined) verdict.detail = boundedDetail;
	const warnings = boundedProbeWarnings(warningValues);
	if (warnings !== undefined) verdict.warnings = warnings;
	verdict.available = available;
	return verdict;
}

/** @param {MxcSdk} sdk @param {ContainerRequest} request */
function requestVerdict(sdk, request) {
	const report = sdk.probe(request);
	const tier = safeTier(report.tier);
	const denyPaths = report.probes?.baseContainerSupportsDenyPaths === true;
	const detail = processContainerUnavailableDetail(report, tier, denyPaths, "request");
	const warnings = boundedProbeWarnings(report.warnings);
	return {
		available: detail === undefined,
		backend: "processcontainer",
		request: true,
		tier,
		denyPaths,
		...(detail !== undefined ? { detail } : {}),
		...(warnings !== undefined ? { warnings } : {}),
	};
}

/** @param {string | undefined} supplied */
async function readRequest(supplied) {
	if (supplied !== undefined) return JSON.parse(supplied);
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) input += String(chunk);
	return JSON.parse(input);
}

/**
 * Emit one safe JSON line and return zero for a reportable unavailable verdict.
 * A caller still treats unavailable, malformed output and helper failure alike.
 * @param {string[]} argv
 * @param {MxcProbeDeps} [deps]
 */
export async function mxcProbeMain(argv, deps = {}) {
	const stdout = deps.stdout ?? process.stdout;
	/** @type {Backend | "unknown"} */
	let backend = "unknown";
	const parsed = parseProbeArgs(argv);
	backend = parsed.backend;
	// Invalid helper input is a process failure, not an SDK availability verdict.
	// Reading it before the SDK import also keeps malformed-input tests host-independent.
	const request = parsed.request ? await readRequest(deps.input) : undefined;
	try {
		const sdk = await (deps.importSdk ?? (async () => await import("@microsoft/mxc-sdk/v1")))();
		const verdict = parsed.request
			? requestVerdict(sdk, /** @type {ContainerRequest} */ (request))
			: hostVerdict(parsed.backend, sdk);
		stdout.write(`${JSON.stringify(verdict)}\n`);
	} catch (error) {
		stdout.write(`${JSON.stringify({ available: false, backend, detail: safeDetail(error) })}\n`);
	}
	return 0;
}

/** @param {Backend} backend @param {ProbeRuntime} runtime @param {number} timeoutMs @param {typeof spawnSync} [spawnProbe] */
export function runMxcProbe(backend, runtime, timeoutMs, spawnProbe = spawnSync) {
	/** @type {import("node:child_process").SpawnSyncReturns<string>} */
	let result;
	try {
		result = spawnProbe(runtime.node, [runtime.probe, "--backend", backend], {
			timeout: timeoutMs,
			encoding: "utf8",
			windowsHide: true,
			maxBuffer: MAX_PROBE_OUTPUT,
		});
	} catch {
		return unavailable("MXC host probe could not be spawned");
	}
	if (result.error !== undefined) {
		const code = /** @type {NodeJS.ErrnoException} */ (result.error).code;
		return unavailable(code === "ETIMEDOUT" ? `MXC host probe timed out after ${timeoutMs}ms` : "MXC host probe failed to run");
	}
	if (result.status !== 0) return unavailable(`MXC host probe exited with status ${String(result.status)}`);
	return parseMxcProbeOutput(result.stdout, backend);
}

/**
 * Windows request probing is a separate bounded Node process. The complete
 * request is stdin-only and never appears in argv or a temporary file.
 * @param {ContainerRequest} request
 * @param {ProbeRuntime} runtime
 * @param {number} timeoutMs
 * @param {typeof spawnSync} [spawnProbe]
 */
export function runMxcRequestProbe(request, runtime, timeoutMs, spawnProbe = spawnSync) {
	/** @type {import("node:child_process").SpawnSyncReturns<string>} */
	let result;
	try {
		result = spawnProbe(runtime.node, [runtime.probe, "--backend", "processcontainer", "--request"], {
			input: JSON.stringify(request),
			timeout: timeoutMs,
			encoding: "utf8",
			windowsHide: true,
			maxBuffer: MAX_PROBE_OUTPUT,
		});
	} catch (error) {
		throw new Error(`request probe could not be spawned: ${safeDetail(error)}`);
	}
	if (result.error !== undefined) {
		const code = /** @type {NodeJS.ErrnoException} */ (result.error).code;
		throw new Error(code === "ETIMEDOUT" ? `request probe timed out after ${timeoutMs}ms` : "request probe failed to run");
	}
	if (result.status !== 0) throw new Error(`request probe exited with status ${String(result.status)}`);
	const verdict = parseMxcProbeOutput(result.stdout, "processcontainer", true);
	if (!verdict.usable) throw new Error(verdict.detail ?? "request probe reported unavailable");
}
