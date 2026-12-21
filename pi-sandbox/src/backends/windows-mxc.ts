import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BackendHooks, MxcProbeVerdict, PlatformBackend, RunnerPolicy } from "./types";
import {
	type MxcNodeRuntimeVersions,
	mxcNodeRuntimeSupported,
	resolveWindowsNode,
	WINDOWS_EXTRA_ROOTS,
	WINDOWS_TOOL_STORAGE_IGNORED_WARNING,
	WINDOWS_TOOL_STORAGE_STATUS_LINE,
} from "./windows-runtime";

/**
 * windows-mxc 后端的 TS 侧：Node/helper 前置检查、同步主机探测与 runner argv。
 * 真正的 request 级 probe、策略映射和进程启动由 `src/win32/mxc-runner.js` 负责。
 */

export interface MxcAvailability {
	node: string;
	runner: string;
	probe: string;
}

/** 默认 MXC runner：Task 3 创建；缺失时本 rung 不可用并沿 Windows 链回退 ACL。 */
function defaultWindowsMxcRunnerPath(): string {
	return fileURLToPath(new URL("../win32/mxc-runner.js", import.meta.url));
}

function defaultWindowsMxcProbePath(): string {
	return fileURLToPath(new URL("../win32/mxc-probe.js", import.meta.url));
}

/**
 * MXC rung 的前置检查：受支持的 Node 运行时、node 可执行文件、runner 与 probe 两个入口文件。
 * SDK 是否可解析、原生库是否可加载由 probe 脚本判定，失败同样回退 ACL。
 *
 * `windowsMxcRung` 存在时其返回值即结论（含显式 undefined），供测试完整注入。
 * `versions` 仅用于测试 Node 版本门控；生产读取当前 `process.versions`。
 */
export function windowsMxcAvailability(
	hooks: BackendHooks = {},
	versions: MxcNodeRuntimeVersions = process.versions,
): MxcAvailability | undefined {
	if (hooks.windowsMxcRung !== undefined) return hooks.windowsMxcRung();
	if (!mxcNodeRuntimeSupported(versions)) return undefined;

	const node = resolveWindowsNode(hooks);
	const runner = hooks.windowsMxcRunnerPath ?? defaultWindowsMxcRunnerPath();
	const probe = hooks.windowsMxcProbePath ?? defaultWindowsMxcProbePath();
	if (node === undefined || !existsSync(runner) || !existsSync(probe)) return undefined;
	return { node, runner, probe };
}

function unavailable(detail: string): MxcProbeVerdict {
	return { usable: false, detail };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeDetail(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const detail = value.replace(/\s+/gu, " ").trim().slice(0, 300);
	return detail.length > 0 ? detail : undefined;
}

/**
 * Parse the single JSON line emitted by mxc-probe.js.
 *
 * Usable requires base-container, no reported error and the deny-path capability.
 * Both the compact helper field (`denyPaths`) and the SDK's raw fact name
 * (`probes.baseContainerSupportsDenyPaths`) are accepted. When both are present they
 * must be booleans and agree; contradictory or malformed capability facts fail closed.
 * Every other malformed shape, including empty output, is unusable.
 */
export function parseMxcProbeOutput(stdout: string): MxcProbeVerdict {
	const text = stdout.trim();
	if (text.length === 0) return unavailable("mxc probe produced no output");

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return unavailable("mxc probe output is not valid JSON");
	}
	if (!isRecord(parsed)) return unavailable("mxc probe output is not a JSON object");

	const tier = typeof parsed.tier === "string" ? parsed.tier : undefined;
	const nestedProbes = isRecord(parsed.probes) ? parsed.probes : undefined;
	const compactPresent = Object.hasOwn(parsed, "denyPaths");
	const nestedPresent =
		nestedProbes !== undefined && Object.hasOwn(nestedProbes, "baseContainerSupportsDenyPaths");
	const compactDenyPaths = parsed.denyPaths;
	const nestedDenyPaths = nestedProbes?.baseContainerSupportsDenyPaths;
	let denyPaths: boolean | undefined;
	let capabilityProblem: string | undefined;
	if (compactPresent && typeof compactDenyPaths !== "boolean") {
		capabilityProblem = "mxc probe reported a non-boolean denyPaths fact";
	} else if (nestedPresent && typeof nestedDenyPaths !== "boolean") {
		capabilityProblem = "mxc probe reported a non-boolean baseContainerSupportsDenyPaths fact";
	} else if (compactPresent && nestedPresent && compactDenyPaths !== nestedDenyPaths) {
		capabilityProblem = "mxc probe reported contradictory deny-path facts";
	} else if (typeof compactDenyPaths === "boolean") {
		denyPaths = compactDenyPaths;
	} else if (typeof nestedDenyPaths === "boolean") {
		denyPaths = nestedDenyPaths;
	}
	const hasError = parsed.error !== undefined && parsed.error !== null;
	// Raw SDK probe JSON has no `available` field, so absence is accepted only when the
	// tier/deny facts themselves prove usability. When present, it must be exactly true.
	const availableOk = parsed.available === undefined || parsed.available === true;
	const usable =
		availableOk && capabilityProblem === undefined && !hasError && tier === "base-container" && denyPaths === true;

	const verdict: MxcProbeVerdict = { usable };
	if (tier !== undefined) verdict.tier = tier;
	if (denyPaths !== undefined) verdict.denyPaths = denyPaths;
	if (!usable) {
		verdict.detail =
			capabilityProblem ??
			safeDetail(parsed.detail) ??
			(hasError ? safeDetail(parsed.error) : undefined) ??
			"mxc probe does not provide base-container with deny-path support";
	}
	return verdict;
}

/** Run the probe helper synchronously; any spawn/timeout/exit failure is unusable. */
function runMxcProbe(availability: MxcAvailability, timeoutMs: number): MxcProbeVerdict {
	let result: SpawnSyncReturns<string>;
	try {
		result = spawnSync(availability.node, [availability.probe], {
			timeout: timeoutMs,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
		});
	} catch {
		return unavailable("mxc probe could not be spawned");
	}

	if (result.error !== undefined) {
		const code = (result.error as NodeJS.ErrnoException).code;
		const detail =
			code === "ETIMEDOUT"
				? `mxc probe timed out after ${timeoutMs}ms`
				: `mxc probe failed to run${code === undefined ? "" : ` (${code})`}`;
		return unavailable(detail);
	}
	if (result.status !== 0) {
		return unavailable(`mxc probe exited with status ${String(result.status)}`);
	}
	return parseMxcProbeOutput(result.stdout);
}

export function windowsMxcRunnerArgv(policy: RunnerPolicy, availability: MxcAvailability): string[] {
	const args = [
		availability.node,
		availability.runner,
		"--workspace",
		policy.workspaceRoot,
		"--temp",
		policy.tempRoot,
		"--mode",
		policy.mode,
		"--probe-timeout",
		String(policy.probeTimeoutMs),
	];
	if (policy.mode === "workspace-write") {
		for (const dir of policy.extraRoots ?? []) args.push("--writable", dir);
		if (policy.protectedProjectRoot !== undefined) {
			args.push("--protected", policy.protectedProjectRoot, "--no-acl-fallback");
		}
	}
	return args;
}

export const windowsMxcBackend: PlatformBackend = {
	kind: "windows-mxc",
	platforms: ["win32"],
	// ProcessContainer still cannot make every host path read-only and keeps the Windows
	// hard-link/read-access limitations; selection reports the same partial enforcement as ACL.
	enforcement: "partial",
	// Selection only accepts the base-container deny-path capability, and the runner maps both
	// the lexical protected root and its realpath into deniedPaths.
	supportsProjectConfig: true,
	processExtraRoots: WINDOWS_EXTRA_ROOTS,
	fenceExtraRoots: WINDOWS_EXTRA_ROOTS,
	denialSignatures: ["access is denied", "access to the path", "permission denied", "operation not permitted"],
	// A pre-spawn failure in the MXC helper may report either its own signature or the ACL
	// in-process fallback signature. exit 127 is the runner-failure gate for both.
	failureRules: [
		{
			allowedExitCodes: [127],
			fatalSignatures: ["windows-mxc-run: ", "windows-acl-run: "],
		},
	],
	discoversGpuDevices: false,
	// Built-in tool storage is not probed or granted on Windows; configured extra directories
	// are represented separately by the process/fence capability rows.
	toolStorageStatusLine: WINDOWS_TOOL_STORAGE_STATUS_LINE,
	toolStorageIgnoredWarning: WINDOWS_TOOL_STORAGE_IGNORED_WARNING,
	prepare: (hooks) => {
		let resolved: MxcAvailability | undefined;
		try {
			resolved = windowsMxcAvailability(hooks);
		} catch {
			// A throwing injected resolver or filesystem check must fall through to ACL,
			// never abort runner selection.
			resolved = undefined;
		}
		if (resolved === undefined) {
			return {
				ok: false,
				detail:
					"win32 mxc runner is not resolvable (unsupported Node runtime, missing runner/probe file, or a node executable)",
			};
		}
		return { ok: true, argvPrefix: (policy) => windowsMxcRunnerArgv(policy, resolved) };
	},
	probe: (hooks, timeoutMs) => {
		try {
			const resolved = windowsMxcAvailability(hooks);
			if (resolved === undefined) return "unusable";
			const verdict = hooks.windowsMxcProbe?.(timeoutMs) ?? runMxcProbe(resolved, timeoutMs);
			return verdict.usable ? "partial" : "unusable";
		} catch {
			// A broken rung resolver, injected probe or unexpected native/helper failure must
			// fall back, never select MXC on an unknown verdict.
			return "unusable";
		}
	},
};
