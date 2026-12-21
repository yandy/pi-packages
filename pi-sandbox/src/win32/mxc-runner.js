// @ts-check
/**
 * Standalone Windows MXC ProcessContainer runner.
 *
 * The TypeScript seam supplies only argv. This helper validates and prepares
 * the request, performs host and request probes, then starts the command once
 * with inherited stdio. Import/host-probe/preparation failures may fall back to
 * the ACL main() in-process only when neither a protected root nor
 * --no-acl-fallback was passed. Either one independently forbids fallback: ACL
 * cannot preserve the nested project-config boundary. Request-probe failures
 * use the same pre-spawn fallback gate; every failure after a spawn attempt
 * fails closed.
 * @module
 */

import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isEntryPoint, RUNNER_FAILURE_EXIT, requireDirectory } from "./cli.js";
import { win32SyncBindings } from "./ffi.js";
import { buildContainerRequest, buildFilesystemPolicy, normalizeWindowsPath } from "./mxc-policy.js";
import { main as aclMain } from "./runner.js";

const MXC_SIGNATURE = "windows-mxc-run";
const ACL_SIGNATURE = "windows-acl-run";

/**
 * @typedef {"read-only" | "workspace-write"} SandboxMode
 * @typedef {object} MxcArgs
 * @property {string} workspace
 * @property {string} temp
 * @property {SandboxMode} mode
 * @property {string[]} writables
 * @property {string} [protectedRoot]
 * @property {boolean} noAclFallback
 * @property {number} probeTimeoutMs
 * @property {string} command
 * @property {string[]} args
 * @typedef {object} ProtectedRootPreparation
 * @property {(path: string, options: {recursive: true}) => unknown} mkdir
 * @property {(path: string) => {isDirectory: () => boolean, isSymbolicLink: () => boolean}} lstat
 * @property {(path: string) => string} realpath
 * @typedef {object} ProbeReport
 * @property {boolean} [available]
 * @property {string} [tier]
 * @property {boolean} [denyPaths]
 * @property {unknown} [error]
 * @property {unknown} [detail]
 * @property {string[]} [warnings]
 * @property {{baseContainerSupportsDenyPaths?: boolean}} [probes]
 * @typedef {object} MxcChild
 * @property {() => Promise<{exitCode: number, timedOut: boolean}>} wait
 * @property {() => void} dispose
 * @typedef {object} MxcSdk
 * @property {(request?: unknown) => ProbeReport} probe
 * @property {(request: unknown, options: {stdio: "inherit"}) => Promise<MxcChild>} spawnWithExtendedOptions
 * @typedef {object} MxcRunnerDeps
 * @property {string} [cwd]
 * @property {Record<string, string | undefined>} [environment]
 * @property {{getLogicalDrives: () => number, getDriveTypeW: (root: string) => number}} [driveApi]
 * @property {(label: string, path: string) => void} [validateDirectory]
 * @property {(root: string) => {path: string, realPath: string}} [prepareProtectedRoot]
 * @property {() => Promise<MxcSdk>} [importSdk]
 * @property {(rawArgs: string[]) => Promise<number>} [aclMain]
 * @property {string} [probePath]
 * @property {typeof spawnSync} [spawnSync]
 * @property {{write: (chunk: string) => unknown}} [stderr]
 */

/** @param {unknown} error */
function detail(error) {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
	return message.replace(/\s+/gu, " ").trim().slice(0, 500) || "unknown MXC runner failure";
}

/**
 * Parse the exact windowsMxcRunnerArgv surface. Parsing stops at `--`; command
 * tokens after it remain verbatim even when they look like helper flags.
 * @param {string[]} raw
 * @returns {MxcArgs}
 */
export function parseMxcArgs(raw) {
	let workspace;
	let temp;
	/** @type {SandboxMode | undefined} */
	let mode;
	/** @type {string[]} */
	const writables = [];
	let protectedRoot;
	let noAclFallback = false;
	let probeTimeoutMs = 5000;
	let index = 0;
	for (; index < raw.length; index += 1) {
		const token = raw[index];
		if (token === "--") {
			index += 1;
			break;
		}
		if (token === "--no-acl-fallback") {
			noAclFallback = true;
			continue;
		}
		index += 1;
		const value = raw[index];
		if (value === undefined) throw new Error(`missing value after ${String(token)}`);
		switch (token) {
			case "--workspace": workspace = value; break;
			case "--temp": temp = value; break;
			case "--mode": mode = value === "read-only" || value === "workspace-write" ? value : undefined; break;
			case "--writable": writables.push(value); break;
			case "--protected": protectedRoot = value; break;
			case "--probe-timeout": {
				probeTimeoutMs = Number(value);
				if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
					throw new Error("--probe-timeout must be a positive finite number");
				}
				break;
			}
			default: throw new Error(`unknown argument: ${String(token)}`);
		}
		if (token === "--mode" && mode === undefined) throw new Error(`unknown mode: ${value}`);
	}
	if (workspace === undefined) throw new Error("missing --workspace");
	if (temp === undefined) throw new Error("missing --temp");
	if (mode === undefined) throw new Error(`unknown mode: undefined`);
	const argv = raw.slice(index);
	const command = argv[0];
	if (command === undefined) throw new Error("missing command after --");
	return { workspace, temp, mode, writables, protectedRoot, noAclFallback, probeTimeoutMs, command, args: argv.slice(1) };
}

/**
 * Materialize a missing protected directory without deleting or replacing an
 * existing reparse point. Both the lexical root and its resolved target are
 * returned so the policy can deny and RW-filter both aliases.
 * @param {string} root
 * @param {ProtectedRootPreparation} [deps]
 * @returns {{path: string, realPath: string}}
 */
export function prepareProtectedRoot(root, deps = {
	mkdir: (path) => mkdirSync(path, { recursive: true }),
	lstat: (path) => lstatSync(path),
	realpath: (path) => realpathSync.native(path),
}) {
	const lexical = normalizeWindowsPath("protected root", root);
	deps.mkdir(lexical, { recursive: true });
	const stats = deps.lstat(lexical);
	if (!stats.isDirectory() && !stats.isSymbolicLink()) {
		throw new Error(`protected root is not a directory or reparse point: ${lexical}`);
	}
	return { path: lexical, realPath: normalizeWindowsPath("protected realpath", deps.realpath(lexical)) };
}

/** @param {ProbeReport | unknown} report @param {string} stage */
function probeProblem(report, stage) {
	if (report === null || typeof report !== "object") return `${stage} probe returned no report`;
	const value = /** @type {ProbeReport} */ (report);
	if (value.available === false) return `${stage} probe: ${detail(value.detail ?? "reported unavailable")}`;
	if (value.available !== undefined && value.available !== true) return `${stage} probe returned malformed availability`;
	if (value.error !== undefined && value.error !== null) return `${stage} probe: ${detail(value.error)}`;
	if (value.tier !== "base-container") return `${stage} probe did not select base-container`;
	const denyPaths = value.denyPaths ?? value.probes?.baseContainerSupportsDenyPaths;
	if (denyPaths !== true) return `${stage} probe did not confirm deny-path support`;
	return undefined;
}

/**
 * Probe one request in a fresh Node process so a slow UNC/path cannot block the
 * runner indefinitely. The complete request travels only over stdin; a timeout,
 * helper failure or malformed verdict is a pre-spawn probe failure.
 * @param {unknown} request
 * @param {number} timeoutMs
 * @param {MxcRunnerDeps} deps
 * @returns {void}
 */
function probeRequest(request, timeoutMs, deps) {
	const probePath = deps.probePath ?? fileURLToPath(new URL("./mxc-probe.js", import.meta.url));
	const spawnProbe = deps.spawnSync ?? spawnSync;
	let result;
	try {
		result = spawnProbe(process.execPath, [probePath, "--request"], {
			input: JSON.stringify(request),
			timeout: timeoutMs,
			encoding: "utf8",
			windowsHide: true,
			maxBuffer: 1024 * 1024,
		});
	} catch (error) {
		throw new Error(`request probe could not be spawned: ${detail(error)}`);
	}
	if (result.error !== undefined) {
		const code = /** @type {NodeJS.ErrnoException} */ (result.error).code;
		if (code === "ETIMEDOUT") throw new Error(`request probe timed out after ${timeoutMs}ms`);
		throw new Error(`request probe failed to run${code === undefined ? "" : ` (${code})`}`);
	}
	if (result.status !== 0) throw new Error(`request probe exited with status ${String(result.status)}`);
	let report;
	try {
		report = JSON.parse(result.stdout);
	} catch {
		throw new Error("request probe output is not valid JSON");
	}
	const problem = probeProblem(report, "request");
	if (problem !== undefined) throw new Error(problem);
}

/** @param {MxcArgs} parsed */
function aclArgv(parsed) {
	const args = ["--workspace", parsed.workspace, "--temp", parsed.temp, "--mode", parsed.mode];
	for (const root of parsed.writables) args.push("--writable", root);
	args.push("--", parsed.command, ...parsed.args);
	return args;
}

/**
 * Run one command and return its exit code. Every runner-owned failure returns
 * 127 with a stable signature; a command's nonzero exit is returned unchanged.
 * @param {string[]} rawArgs
 * @param {MxcRunnerDeps} [deps]
 * @returns {Promise<number>}
 */
export async function mxcRunnerMain(rawArgs, deps = {}) {
	const stderr = deps.stderr ?? process.stderr;
	/** @type {(signature: string, error: unknown, suffix?: string) => number} */
	const report = (signature, error, suffix = "") => {
		try {
			stderr.write(`${signature}: ${detail(error)}${suffix}\n`);
		} catch {
			// A closed diagnostic stream must not turn fail-closed into success.
		}
		return RUNNER_FAILURE_EXIT;
	};
	/** @type {MxcArgs} */
	let parsed;
	try {
		parsed = parseMxcArgs(rawArgs);
	} catch (error) {
		return report(MXC_SIGNATURE, error);
	}
	const runAcl = deps.aclMain ?? aclMain;
	/** @type {(error: unknown) => Promise<number>} */
	const fallback = async (error) => {
		// The helper enforces this boundary independently of the TS seam. A
		// protected root is sufficient reason to fail closed even if the explicit
		// flag was accidentally omitted; the flag alone is also authoritative.
		if (parsed.protectedRoot !== undefined || parsed.noAclFallback) {
			const reason = parsed.noAclFallback
				? "ACL fallback is disabled by --no-acl-fallback"
				: "ACL fallback is disabled because a protected root requires MXC";
			return report(MXC_SIGNATURE, error, `; ${reason}`);
		}
		try {
			return await runAcl(aclArgv(parsed));
		} catch (aclError) {
			return report(ACL_SIGNATURE, aclError);
		}
	};

	/** @type {ReturnType<typeof buildContainerRequest>} */
	let request;
	try {
		const validate = deps.validateDirectory ?? requireDirectory;
		const roots = [
			["--workspace", parsed.workspace],
			["--temp", parsed.temp],
			...parsed.writables.map((root) => ["--writable", root]),
		];
		for (const [label, root] of roots) validate(label, normalizeWindowsPath(label, root));
		const prepared = parsed.protectedRoot === undefined
			? undefined
			: (deps.prepareProtectedRoot ?? prepareProtectedRoot)(parsed.protectedRoot);
		const driveApi = deps.driveApi ?? win32SyncBindings();
		const logicalDrives = driveApi.getLogicalDrives();
		if (logicalDrives === 0) throw new Error("GetLogicalDrives failed");
		const cwd = deps.cwd ?? process.cwd();
		const environment = deps.environment ?? process.env;
		const filesystem = buildFilesystemPolicy({
			workspace: parsed.workspace,
			temp: parsed.temp,
			mode: parsed.mode,
			writables: parsed.writables,
			protectedRoot: prepared?.path,
			protectedRealPath: prepared?.realPath,
			cwd,
			systemDrive: Object.entries(environment).find(([key]) => key.toUpperCase() === "SYSTEMDRIVE")?.[1],
			logicalDrives,
			getDriveType: (root) => driveApi.getDriveTypeW(root),
		});
		request = buildContainerRequest({ command: parsed.command, args: parsed.args, cwd, environment, filesystem });
	} catch (error) {
		return fallback(error);
	}

	/** @type {MxcSdk} */
	let sdk;
	try {
		sdk = await (deps.importSdk ?? (async () => /** @type {MxcSdk} */ (await import("@microsoft/mxc-sdk/v1"))))();
	} catch (error) {
		return fallback(error);
	}
	try {
		const problem = probeProblem(sdk.probe(), "host");
		if (problem !== undefined) throw new Error(problem);
	} catch (error) {
		return fallback(error);
	}
	try {
		probeRequest(request, parsed.probeTimeoutMs, deps);
	} catch (error) {
		// Request probing is still pre-spawn preparation. Read-only calls without
		// either fallback gate may use ACL; protected workspace-write calls fail closed.
		return fallback(error);
	}

	try {
		// This is the point of no return: even a synchronous spawn rejection may
		// have uncertain side effects, so no automatic second execution is allowed.
		const child = await sdk.spawnWithExtendedOptions(request, { stdio: "inherit" });
		try {
			const result = await child.wait();
			return result.exitCode;
		} finally {
			child.dispose();
		}
	} catch (error) {
		return report(MXC_SIGNATURE, error);
	}
}

if (isEntryPoint(import.meta.url)) {
	mxcRunnerMain(process.argv.slice(2)).then(
		(code) => { process.exitCode = code; },
		(error) => {
			try { process.stderr.write(`${MXC_SIGNATURE}: ${detail(error)}\n`); } catch { /* fail closed */ }
			process.exitCode = RUNNER_FAILURE_EXIT;
		},
	);
}
