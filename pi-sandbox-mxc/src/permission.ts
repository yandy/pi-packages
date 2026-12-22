import { existsSync } from "node:fs";
import { join } from "node:path";
import { chainFor, selectRunner } from "./backends";
import { getSandboxConfig } from "./config";
import { detectHost, type Host } from "./host";
import { canonicalPath, isSandboxMode, SANDBOX_MODES, type SandboxMode } from "./policy";
import { projectConfigDir } from "./protected";
import type { SessionTemp } from "./session-temp";
import { detectedToolStorageProfiles } from "./tool-storage/index";
import { readProjectTrusted, resolveWorkspaceConfig } from "./workspace-config";

/**
 * 进程级用户覆盖（spec §8/§9）：一个 pi 进程只有一个人类用户，/permission 设置的
 * 覆盖对父会话与所有子会话的下一次工具调用立即生效。这是救活被卡子 agent 的
 * 唯一持久杠杆（子会话 hasUI=false，escalation 一律 fail-closed）。
 */
export interface PermissionState {
	override: SandboxMode | null;
}

export function createPermissionState(): PermissionState {
	return { override: null };
}

/** 进程全局槽位键：带包名前缀，避免与其他扩展的 globalThis 使用相撞。 */
const PERMISSION_STATE_KEY = Symbol.for("@yandy0725/pi-sandbox-mxc:permission-state");

function getOrCreatePermissionState(): PermissionState {
	const store = globalThis as Record<symbol, unknown>;
	const existing = store[PERMISSION_STATE_KEY] as PermissionState | undefined;
	if (existing !== undefined) return existing;
	const state = createPermissionState();
	store[PERMISSION_STATE_KEY] = state;
	return state;
}

/**
 * 进程级单例（spec §9），必须挂 **globalThis** 而不是模块级变量：宿主的扩展模块缓存以
 * (cwd, generation) 为令牌（`dist/core/extensions/loader.js` 的 `useExtensionCacheCwd` /
 * `loadExtensionModule`），令牌变化即 `clearExtensionCache()` + `createJiti({ moduleCache: false })`
 * 重新 import 整个扩展——pi-subagents 的子会话 cwd 为 `params.cwd ?? snapshot.cwd`（可与父不同），
 * `/reload` 也会清缓存。模块级变量在这些情形下会重新初始化成 `{ override: null }`，父会话设的
 * `/permission` 覆盖对子会话（或 reload 后的新实例）不可见：表现为"我明明放宽了，它还是被拒"。
 * globalThis 槽位在同进程内被所有模块实例共享，因此先设/后设、同 cwd/异 cwd 都能看到同一份状态。
 */
export const processPermissionState: PermissionState = getOrCreatePermissionState();

/** 仅供测试复位全局槽位（生产代码不得调用）。 */
export function resetPermissionStateForTests(): void {
	delete (globalThis as Record<symbol, unknown>)[PERMISSION_STATE_KEY];
}

/**
 * 防御性读取会话 id：缺失、非字符串或抛错都归为 null（fail-closed）。tools.ts（denial 记账、会话 temp 根）
 * 与 /permission 的状态行共用同一份读取，不各写一套。
 */
export function readSessionId(ctx: { sessionManager?: { getSessionId(): string } } | undefined): string | null {
	try {
		const sessionId = ctx?.sessionManager?.getSessionId();
		return typeof sessionId === "string" && sessionId.trim().length > 0 ? sessionId.trim() : null;
	} catch {
		return null;
	}
}

export interface PermissionStatusContext {
	isProjectTrusted?: () => boolean;
}

export interface PermissionCommandDeps {
	state: PermissionState;
	/** 生成状态块：effective mode 及来源、选中 MXC backend 与 enforcement、workspace root、会话 temp 根。
	 *  cwd 为发起命令的会话 cwd（C2：pi 从不 chdir，只经 ctx.cwd 可达）；空串表示未知。
	 *  sessionId 为同一命令会话的 id（spec 2026-12-02 §7）；读不到（异常宿主）时为 null。
	 *  statusCtx 暴露宿主项目信任状态；缺失时按不信任处理。 */
	describeStatus: (cwd: string, sessionId: string | null, statusCtx?: PermissionStatusContext) => string;
}

export interface PermissionStatusDescriberDeps {
	state: PermissionState;
	/** Extension activation cwd, used only when the command context has no cwd. */
	fallbackCwd: string;
	host?: Host;
	sessionTemp: Pick<SessionTemp, "path">;
	getGlobalConfig?: typeof getSandboxConfig;
	selectBackend?: typeof selectRunner;
	resolveConfig?: typeof resolveWorkspaceConfig;
	detectedProfiles?: typeof detectedToolStorageProfiles;
	tempExists?: (path: string) => boolean;
	/** Live host query; missing, non-array and throwing results all mean activation unknown. */
	readActiveTools?: () => readonly string[] | undefined;
}

function shellStatusLine(
	host: Host,
	readActiveTools: (() => readonly string[] | undefined) | undefined,
	effective: SandboxMode,
): string | null {
	if (!host.refusedShells.includes("bash")) return null;
	if (effective === "danger-full-access") return "shell: unconfined (danger-full-access; confinement inactive)";
	const shells = host.confinableShells.join(" ");
	let active: readonly string[] | undefined;
	try {
		active = readActiveTools?.();
	} catch {
		active = undefined;
	}
	if (!Array.isArray(active)) return `shell: ${shells} only (activation unknown)`;
	const activated = host.confinableShells.every((shell) => active.includes(shell));
	return activated ? `shell: ${shells} only` : `shell: ${shells} only (not activated)`;
}

/**
 * Build the `/permission` status callback for Task 9's registration. This query never prepares temp;
 * all host/config probes are injectable so tests never read the real user's settings.
 */
export function createPermissionStatusDescriber(
	deps: PermissionStatusDescriberDeps,
): (cwd: string, sessionId: string | null, statusCtx?: PermissionStatusContext) => string {
	const host = deps.host ?? detectHost();
	const getGlobalConfig = deps.getGlobalConfig ?? getSandboxConfig;
	const selectBackend = deps.selectBackend ?? selectRunner;
	const resolveConfig = deps.resolveConfig ?? resolveWorkspaceConfig;
	const detectedProfiles = deps.detectedProfiles ?? detectedToolStorageProfiles;
	const tempExists = deps.tempExists ?? existsSync;

	return (cwd, sessionId, statusCtx = {}) => {
		const effectiveCwd = cwd || deps.fallbackCwd;
		const globalConfig = getGlobalConfig({ platform: host.platform });
		const selected = selectBackend(globalConfig.probeTimeoutMs, { platform: host.platform });
		const resolution = resolveConfig({
			cwd: effectiveCwd,
			projectTrusted: readProjectTrusted(statusCtx),
			platform: host.platform,
			globalConfig,
			selected,
		});
		const config = resolution.config;
		const effective = deps.state.override ?? config.mode;
		const source = deps.state.override !== null ? "/permission override" : "config default";
		const backendText =
			effective === "danger-full-access"
				? "bypassed (danger-full-access)"
				: selected.runner === "unavailable"
					? "unavailable (fail-closed: confined commands will be refused)"
					: `${selected.runner} (${selected.enforcement} enforcement)`;
		const canonicalWorkspace = canonicalPath(effectiveCwd);
		const configDir = projectConfigDir(canonicalWorkspace);
		const configDirText = configDir ?? "invalid CONFIG_DIR_NAME";
		const projectSettingsPath = configDir === null ? configDirText : join(configDir, "settings.json");
		const projectConfigText =
			resolution.projectState === "enabled"
				? `enabled (${projectSettingsPath})`
				: resolution.projectState === "untrusted"
					? "ignored (project is not trusted)"
					: resolution.projectState === "unsupported"
						? `ignored (${resolution.runnerKind} cannot protect ${configDirText})`
						: "not present";
		const backend = chainFor(host.platform).find(
			(candidate) => selected.runner !== "unavailable" && candidate.kind === selected.runner,
		);
		const shellSupported = backend?.supportsProjectConfig === true;
		const shellProtection =
			effective === "danger-full-access"
				? "inactive (danger-full-access)"
				: effective === "read-only"
					? "inactive (read-only denies all writes)"
					: shellSupported
						? `read-only in confined shell (${selected.runner})`
						: selected.runner === "unavailable"
							? "confined shell calls refused (unavailable); write/edit still denied"
							: `NOT enforced by confined shell (${selected.runner}); write/edit still denied`;
		const lines = [
			`sandbox mode: ${effective} (${source})`,
			`MXC backend: ${backendText}`,
			`workspace: ${canonicalWorkspace}`,
			`project config: ${projectConfigText}`,
			`project dir: ${configDirText} (write/edit: ${
				effective === "danger-full-access" ? "allowed" : "denied"
			}; shell: ${shellProtection})`,
		];
		const tempPath = deps.sessionTemp.path(sessionId);
		lines.push(`temp: ${tempPath}${tempExists(tempPath) ? "" : " (created on first use)"}`);
		const suffix = effective === "workspace-write" ? "" : ` (inactive: ${effective})`;
		lines.push(
			config.extraWritableDirs.length > 0
				? `extra writable: ${config.extraWritableDirs.join(", ")}${suffix}`
				: "extra writable: none",
		);
		if (!config.toolStorage) {
			lines.push("tool storage: off");
		} else if (selected.runner === "unavailable" || backend === undefined) {
			lines.push("tool storage: unavailable (backend unavailable; inactive)");
		} else if (backend.toolStorageStatusLine !== undefined) {
			lines.push(`${backend.toolStorageStatusLine}${suffix}`);
		} else {
			const profiles = detectedProfiles(canonicalWorkspace);
			lines.push(`tool storage: auto (${profiles.length > 0 ? profiles.join(", ") : "none detected"})${suffix}`);
		}
		const shellLine = shellStatusLine(host, deps.readActiveTools, effective);
		if (shellLine !== null) lines.push(shellLine);
		return lines.join("\n");
	};
}

interface NotifyUI {
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export function createPermissionCommand(deps: PermissionCommandDeps) {
	return {
		description:
			"Show or switch the sandbox permission mode (read-only | workspace-write | danger-full-access), process-wide",
		getArgumentCompletions: (argumentPrefix: string) => {
			const prefix = argumentPrefix.trim();
			return SANDBOX_MODES.filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m }));
		},
		handler: async (
			args: string,
			ctx: { ui: NotifyUI; cwd?: string; sessionManager?: { getSessionId(): string } } & PermissionStatusContext,
		) => {
			const arg = args.trim();
			if (!arg) {
				ctx.ui.notify(deps.describeStatus(ctx.cwd ?? "", readSessionId(ctx), ctx), "info");
				return;
			}
			if (!isSandboxMode(arg)) {
				ctx.ui.notify(`sandbox: unknown mode "${arg}". Available: ${SANDBOX_MODES.join(", ")}`, "error");
				return;
			}
			deps.state.override = arg;
			ctx.ui.notify(`sandbox: permission mode set to ${arg} (process-wide, effective on the next tool call)`, "info");
		},
	};
}
