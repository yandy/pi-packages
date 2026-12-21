import { existsSync } from "node:fs";
import { enumeratePathCandidates } from "@yandy0725/pi-shared/path-exec";
import type { BackendHooks, ExtraRootCapability } from "./types";

/**
 * Windows process and fence surfaces both accept explicitly configured writable directories.
 * Built-in tool storage is never detected or granted automatically; users can still name the
 * concrete storage directory in `extraWritableDirs`.
 */
export const WINDOWS_EXTRA_ROOTS: ExtraRootCapability = { toolStorage: false, configuredDirs: true };

/** Shared /permission wording for Windows backends; the warning explains the extraWritableDirs escape hatch. */
export const WINDOWS_TOOL_STORAGE_STATUS_LINE = "tool storage: not granted on Windows";

/** Shared warning emitted when toolStorage=true cannot grant built-in storage on Windows. */
export const WINDOWS_TOOL_STORAGE_IGNORED_WARNING =
	"sandbox: toolStorage is ignored on Windows: built-in tool storage is not granted automatically. Add its directory to extraWritableDirs explicitly if confined commands need to write it.";

/**
 * bun / 打包运行时的 node 回退依赖项：环境与候选验收谓词。
 * 生产调用不传参（`process.env` + `existsSync`），注入仅供单测。
 */
export interface NodeExecutableDeps {
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
}

/**
 * 按 win32 语义枚举共享 PATH 候选（固定 `node.exe`，不再叠加 PATHEXT），逐项 `existsSync`
 * 验收，首个有效候选即返回。纯探测，不 spawn 任何进程。
 */
export function nodeExecutableOnPath(deps: NodeExecutableDeps = {}): string | undefined {
	const exists = deps.exists ?? existsSync;
	for (const candidate of enumeratePathCandidates("node.exe", { platform: "win32", env: deps.env })) {
		if (exists(candidate)) return candidate;
	}
	return undefined;
}

/** win32 的 node 可执行文件：Node 运行时用 execPath；bun 或打包运行时回退 PATH 上的 node.exe。 */
function defaultNodeExecutable(): string | undefined {
	if (process.versions.node !== undefined && process.versions.bun === undefined) return process.execPath;
	return nodeExecutableOnPath();
}

/**
 * Resolve the node executable shared by the Windows helpers.
 *
 * An own `nodeExecutable` property is authoritative: an explicit `undefined` means that no node
 * executable is available and suppresses the real PATH / execPath probe.
 */
export function resolveWindowsNode(hooks: BackendHooks = {}): string | undefined {
	if (Object.hasOwn(hooks, "nodeExecutable")) return hooks.nodeExecutable;
	return defaultNodeExecutable();
}

export interface MxcNodeRuntimeVersions {
	node?: string;
	bun?: string;
}

/**
 * MXC's inherited-stdio path requires the Windows Node fixes in 24.21+ or 26.8+.
 * Node 25 is not eligible, and Bun never uses the MXC backend.
 *
 * The no-argument form reads `process.versions`; explicit string/object forms are for tests and
 * callers that already captured runtime versions.
 */
export function mxcNodeRuntimeSupported(): boolean;
export function mxcNodeRuntimeSupported(versions: MxcNodeRuntimeVersions): boolean;
export function mxcNodeRuntimeSupported(nodeVersion: string | undefined, bunVersion?: string): boolean;
export function mxcNodeRuntimeSupported(
	...args: [] | [versions: MxcNodeRuntimeVersions] | [nodeVersion: string | undefined, bunVersion?: string]
): boolean {
	const [first, bunVersion] = args as [MxcNodeRuntimeVersions | string | undefined, string?];
	const versions: MxcNodeRuntimeVersions =
		args.length === 0 ? process.versions : typeof first === "object" ? first : { node: first, bun: bunVersion };
	if (versions.bun !== undefined) return false;

	const node = versions.node;
	if (node === undefined) return false;
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(node);
	if (match === null) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major === 24) return minor >= 21;
	if (major === 26) return minor >= 8;
	return major >= 27;
}
