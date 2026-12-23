// @ts-check

import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverBubblewrapReadonlyRoots } from "./bubblewrap-roots.js";
import { RESULT_UNKNOWN_EXIT, STARTUP_FAILURE_EXIT, safeDetail, safeInfoDetail, writeLine } from "./cli.js";
import { buildContainerRequest } from "./mxc-policy.js";
import { runMxcRequestProbe } from "./mxc-probe.js";
import { WORKLOAD_WARNING_PREFIX } from "./workload-warning.js";

const MAX_WORKLOAD_WARNINGS = 5;

/**
 * @typedef {import("../backends/types.js").Backend} Backend
 * @typedef {import("../backends/types.js").ProtectedProjectRoot} ProtectedProjectRoot
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} ContainerRequest
 * @typedef {import("@microsoft/mxc-sdk/v1").MxcProcess} MxcProcess
 * @typedef {typeof import("@microsoft/mxc-sdk/v1")} MxcSdk
 * @typedef {"read-only" | "workspace-write"} SandboxMode
 * @typedef {object} MxcArgs
 * @property {Backend} backend
 * @property {string} workspace
 * @property {string} temp
 * @property {SandboxMode} mode
 * @property {string[]} writables
 * @property {ProtectedProjectRoot} [protectedRoot]
 * @property {number} probeTimeoutMs
 * @property {string[]} command
 * @typedef {object} ProtectedRootPreparation
 * @property {(path: string, options: {recursive: true}) => unknown} mkdir
 * @property {(path: string) => {isDirectory: () => boolean, isSymbolicLink: () => boolean}} lstat
 * @property {(path: string) => string} realpath
 * @typedef {object} MxcRunnerDeps
 * @property {string} [cwd]
 * @property {Record<string, string | undefined>} [environment]
 * @property {(label: string, path: string) => void} [validateDirectory]
 * @property {(writeRoots: readonly string[]) => readonly string[]} [discoverBubblewrapReadonlyRoots]
 * @property {(root: ProtectedProjectRoot) => ProtectedProjectRoot} [prepareProtectedRoot]
 * @property {(environment: Readonly<Record<string, string | undefined>>) => readonly string[] | Promise<readonly string[]>} [listVolumeRoots]
 * @property {() => Promise<MxcSdk>} [importSdk]
 * @property {string} [nodeExecutable]
 * @property {string} [probePath]
 * @property {typeof import("node:child_process").spawnSync} [spawnSync]
 * @property {{write: (chunk: string) => unknown}} [stderr]
 */

/** @param {unknown} value @returns {value is Backend} */
function isBackend(value) {
	return value === "processcontainer" || value === "bubblewrap" || value === "seatbelt";
}

/**
 * Parse the narrow helper surface. Parsing stops at `--`; every later token is
 * workload argv and remains verbatim even when it resembles a helper flag.
 * @param {string[]} raw
 * @returns {MxcArgs}
 */
export function parseMxcArgs(raw) {
	/** @type {Backend | undefined} */
	let backend;
	let workspace;
	let temp;
	/** @type {SandboxMode | undefined} */
	let mode;
	/** @type {string[]} */
	const writables = [];
	let protectedLexical;
	let protectedCanonical;
	let probeTimeoutMs = 5000;
	let index = 0;
	for (; index < raw.length; index += 1) {
		const token = raw[index];
		if (token === "--") {
			index += 1;
			break;
		}
		const value = raw[++index];
		if (value === undefined) throw new Error(`missing value after ${String(token)}`);
		switch (token) {
			case "--backend":
				if (backend !== undefined || !isBackend(value)) throw new Error(`unsupported backend: ${value}`);
				backend = value;
				break;
			case "--workspace": workspace = value; break;
			case "--temp": temp = value; break;
			case "--mode":
				if (value !== "read-only" && value !== "workspace-write") throw new Error(`unknown mode: ${value}`);
				mode = value;
				break;
			case "--writable": writables.push(value); break;
			case "--protected": protectedLexical = value; break;
			case "--protected-canonical": protectedCanonical = value; break;
			case "--probe-timeout":
				probeTimeoutMs = Number(value);
				if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
					throw new Error("--probe-timeout must be a positive finite number");
				}
				break;
			default: throw new Error(`unknown argument: ${String(token)}`);
		}
	}
	if (backend === undefined) throw new Error("missing --backend");
	if (workspace === undefined) throw new Error("missing --workspace");
	if (temp === undefined) throw new Error("missing --temp");
	if (mode === undefined) throw new Error("missing --mode");
	if ((protectedLexical === undefined) !== (protectedCanonical === undefined)) {
		throw new Error("protected lexical and canonical paths must be supplied together");
	}
	const command = raw.slice(index);
	if (command.length === 0 || command[0].length === 0) throw new Error("missing command after --");
	return {
		backend,
		workspace,
		temp,
		mode,
		writables,
		protectedRoot: protectedLexical === undefined
			? undefined
			: { lexicalPath: protectedLexical, canonicalPath: /** @type {string} */ (protectedCanonical) },
		probeTimeoutMs,
		command,
	};
}

/** Reject traversal before mkdir can have an effect outside the protected root. @param {string} value @param {Backend | undefined} backend */
function validateProtectedLexicalPath(value, backend) {
	const windows = backend === "processcontainer" || (backend === undefined && /^[a-z]:|^[\\]{2}/iu.test(value));
	if (windows) {
		if (/(?:^|[\\/])\.\.(?=[\\/]|$)/u.test(value)) throw new Error("protected root must not contain .. segments");
		const root = path.win32.parse(value).root;
		if (!path.win32.isAbsolute(value) || !(/^[a-z]:\\$/iu.test(root) || /^[\\]{2}[^\\]+\\[^\\]+\\$/u.test(root))) {
			throw new Error("protected root must be an absolute Windows path with a volume root");
		}
		return;
	}
	if (/(?:^|\/)\.\.(?=\/|$)/u.test(value)) throw new Error("protected root must not contain .. segments");
	if (!path.posix.isAbsolute(value)) throw new Error("protected root must be an absolute POSIX path");
}

/**
 * Materialize a missing protected directory and refresh its resolved alias.
 * The TypeScript-side canonical path is only a hint: filesystem changes before
 * helper startup must not leave a stale deny target. Neither alias is replaced.
 * @param {ProtectedProjectRoot} root
 * @param {ProtectedRootPreparation} [deps]
 * @param {Backend} [backend]
 */
export function prepareProtectedRoot(root, deps = {
	mkdir: (path) => mkdirSync(path, { recursive: true }),
	lstat: (path) => lstatSync(path),
	realpath: (path) => realpathSync.native(path),
}, backend) {
	if (root.lexicalPath.length === 0 || root.canonicalPath.length === 0) {
		throw new Error("protected lexical and canonical paths must be non-empty");
	}
	validateProtectedLexicalPath(root.lexicalPath, backend);
	deps.mkdir(root.lexicalPath, { recursive: true });
	const stats = deps.lstat(root.lexicalPath);
	if (!stats.isDirectory() && !stats.isSymbolicLink()) {
		throw new Error("protected root is not a directory or symlink");
	}
	return { lexicalPath: root.lexicalPath, canonicalPath: deps.realpath(root.lexicalPath) };
}

/** @param {string} label @param {string} path */
function requireDirectory(label, path) {
	if (!statSync(path).isDirectory()) throw new Error(`${label} is not a directory`);
}

/** @param {Readonly<Record<string, string | undefined>>} environment */
async function listWindowsVolumes(environment) {
	const { listReadonlyVolumeRoots } = await import("./win32-drives.js");
	return listReadonlyVolumeRoots(environment);
}

/**
 * Execute exactly one SDK spawn attempt. Startup/admission failures return 127;
 * after a handle is returned, an unavailable terminal result returns 125.
 * @param {string[]} rawArgs
 * @param {MxcRunnerDeps} [deps]
 * @returns {Promise<number>}
 */
export async function mxcRunnerMain(rawArgs, deps = {}) {
	const stderr = deps.stderr ?? process.stderr;
	/** @param {string} signature @param {unknown} error @param {number} code */
	const report = (signature, error, code) => {
		writeLine(stderr, `${signature}: ${safeDetail(error)}\n`);
		return code;
	};
	/** @type {MxcArgs} */
	let parsed;
	try {
		parsed = parseMxcArgs(rawArgs);
	} catch (error) {
		return report("sandbox-mxc-run", error, STARTUP_FAILURE_EXIT);
	}

	/** @type {ContainerRequest} */
	let request;
	/** @type {MxcSdk} */
	let sdk;
	try {
		const validate = deps.validateDirectory ?? requireDirectory;
		validate("--workspace", parsed.workspace);
		validate("--temp", parsed.temp);
		for (const root of parsed.writables) validate("--writable", root);
		const writeRoots = parsed.mode === "workspace-write"
			? [parsed.workspace, parsed.temp, ...parsed.writables]
			: [];
		const bubblewrapReadonlyRoots = parsed.backend === "bubblewrap"
			? (deps.discoverBubblewrapReadonlyRoots ?? discoverBubblewrapReadonlyRoots)(writeRoots)
			: undefined;
		const prepareProtected = deps.prepareProtectedRoot ?? ((root) => prepareProtectedRoot(root, undefined, parsed.backend));
		const protectedProjectRoot = parsed.protectedRoot === undefined ? undefined : prepareProtected(parsed.protectedRoot);
		const environment = deps.environment ?? process.env;
		const volumeRoots = parsed.backend === "processcontainer"
			? await (deps.listVolumeRoots ?? listWindowsVolumes)(environment)
			: undefined;
		request = buildContainerRequest({
			backend: parsed.backend,
			mode: parsed.mode,
			workspaceRoot: parsed.workspace,
			tempRoot: parsed.temp,
			extraRoots: parsed.writables,
			protectedProjectRoot,
			probeTimeoutMs: parsed.probeTimeoutMs,
			command: parsed.command,
			workingDirectory: deps.cwd ?? process.cwd(),
			environment,
			volumeRoots,
			bubblewrapReadonlyRoots,
		});
		sdk = await (deps.importSdk ?? (async () => await import("@microsoft/mxc-sdk/v1")))();
		if (parsed.backend === "processcontainer") {
			runMxcRequestProbe(request, {
				node: deps.nodeExecutable ?? process.execPath,
				probe: deps.probePath ?? fileURLToPath(new URL("./mxc-probe-entry.js", import.meta.url)),
			}, parsed.probeTimeoutMs, deps.spawnSync);
		}
	} catch (error) {
		return report("sandbox-mxc-run", error, STARTUP_FAILURE_EXIT);
	}

	/** @type {MxcProcess} */
	let child;
	try {
		// Point of no return: no error path below makes a second spawn attempt.
		child = await sdk.spawnWithExtendedOptions(request, { stdio: "inherit" });
	} catch (error) {
		return report("sandbox-mxc-run", error, STARTUP_FAILURE_EXIT);
	}

	/** @type {number | undefined} */
	let exitCode;
	/** @type {unknown} */
	let terminalError;
	try {
		const result = await child.wait();
		if (!Number.isInteger(result.exitCode) || result.exitCode < 0) {
			throw new Error("MXC returned a malformed terminal result");
		}
		exitCode = result.exitCode;
	} catch (error) {
		terminalError = error;
	}
	try {
		const warnings = child.warnings;
		if (Array.isArray(warnings)) {
			/** @type {Set<string>} */
			const seen = new Set();
			for (const warning of warnings) {
				const detail = safeInfoDetail(warning);
				if (detail === undefined || seen.has(detail)) continue;
				seen.add(detail);
				writeLine(stderr, `\n${WORKLOAD_WARNING_PREFIX}${detail}\n`);
				if (seen.size === MAX_WORKLOAD_WARNINGS) break;
			}
		}
	} catch {
		// Warning diagnostics are best-effort and must not change the workload result.
	}
	try {
		child.dispose();
	} catch (error) {
		terminalError ??= error;
	}
	return terminalError === undefined
		? /** @type {number} */ (exitCode)
		: report("sandbox-mxc-result-unknown", terminalError, RESULT_UNKNOWN_EXIT);
}
