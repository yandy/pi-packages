import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { asRecord, asStringArray, settingsSection } from "@yandy0725/pi-shared/settings";
import { fenceBackendFor } from "./backends";
import { detectHost } from "./host";
import { reportConfigWarning } from "./config-warnings";
import { isSandboxMode, type SandboxMode } from "./policy";

/** global settings.json 的 `extensionSettings.pi-sandbox` 命名空间。 */
export interface SandboxConfig {
	mode: SandboxMode;
	/** 运维覆盖：自定义 bwrap 兼容 runner argv；必须与 runnerFailureSignatures 成对。 */
	runnerCommand: string[] | null;
	runnerFailureSignatures: string[] | null;
	/** 每个功能探测的超时；必须为正有限数（0 对 Node 意味着无超时）。 */
	probeTimeoutMs: number;
	/** Whether built-in storage profiles are enabled for detected tools in workspace-write mode. */
	toolStorage: boolean;
	/** workspace-write 下额外可写目录；来自同一命名空间的 `extraWritableDirs`（已 ~ 展开 + realpath 规范化 + 去重）。 */
	extraWritableDirs: string[];
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
	mode: "workspace-write",
	runnerCommand: null,
	runnerFailureSignatures: null,
	probeTimeoutMs: 5000,
	toolStorage: true,
	extraWritableDirs: [],
};

/** 校验并规范化一份原始命名空间配置；非法即 throw（source 用于报错定位）。 */
export function validateSandboxConfig(raw: Record<string, unknown>, source: string): SandboxConfig {
	let mode: SandboxMode = DEFAULT_SANDBOX_CONFIG.mode;
	if (raw.mode !== undefined) {
		if (isSandboxMode(raw.mode)) mode = raw.mode;
		else
			reportConfigWarning(
				`sandbox: invalid mode ${JSON.stringify(raw.mode)} in ${source}, falling back to "${DEFAULT_SANDBOX_CONFIG.mode}"`,
			);
	}

	const runnerCommand = raw.runnerCommand ?? null;
	const runnerFailureSignatures = raw.runnerFailureSignatures ?? null;
	if ((runnerCommand === null) !== (runnerFailureSignatures === null)) {
		throw new Error(`sandbox: ${source}: runnerCommand and runnerFailureSignatures must be configured together`);
	}
	let parsedRunnerCommand: string[] | null = null;
	if (runnerCommand !== null) {
		parsedRunnerCommand = asStringArray(runnerCommand) ?? null;
		if (parsedRunnerCommand === null) {
			throw new Error(`sandbox: ${source}: runnerCommand must be a string array`);
		}
	}
	let parsedFailureSignatures: string[] | null = null;
	if (runnerFailureSignatures !== null) {
		parsedFailureSignatures = asStringArray(runnerFailureSignatures) ?? null;
		if (parsedFailureSignatures === null) {
			throw new Error(`sandbox: ${source}: runnerFailureSignatures must be a string array`);
		}
		for (const signature of parsedFailureSignatures) {
			if (signature.trim().length === 0 || /[\r\n]/u.test(signature)) {
				throw new Error(`sandbox: ${source}: runnerFailureSignatures entries must be non-empty single-line strings`);
			}
		}
	}

	const probeTimeoutMs = raw.probeTimeoutMs ?? DEFAULT_SANDBOX_CONFIG.probeTimeoutMs;
	if (typeof probeTimeoutMs !== "number" || !Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
		throw new Error(`sandbox: ${source}: probeTimeoutMs must be a positive finite number`);
	}

	let toolStorage = DEFAULT_SANDBOX_CONFIG.toolStorage;
	if (raw.toolStorage !== undefined) {
		if (typeof raw.toolStorage === "boolean") toolStorage = raw.toolStorage;
		else
			reportConfigWarning(
				`sandbox: invalid toolStorage ${JSON.stringify(raw.toolStorage)} in ${source}, falling back to ${DEFAULT_SANDBOX_CONFIG.toolStorage}`,
			);
	}

	return {
		mode,
		runnerCommand: parsedRunnerCommand,
		runnerFailureSignatures: parsedFailureSignatures,
		probeTimeoutMs,
		toolStorage,
		// 该字段由 loadWritableDirs() 单独解析并在 load/getSandboxConfig 里合并。
		extraWritableDirs: [],
	};
}

/** `~` / `~/…` / win32 `~\…` → 家目录；不支持 `~user`，其余原样返回。 */
function expandHome(entry: string): string {
	if (entry === "~") return homedir();
	if (entry.startsWith("~/") || entry.startsWith("~\\")) return join(homedir(), entry.slice(2));
	return entry;
}

/** agent 目录的 canonical 形态；目录尚不存在时退回 resolvePath 的绝对形态。 */
function canonicalAgentDir(): string {
	const agentDir = resolvePath(getAgentDir());
	try {
		return realpathSync.native(agentDir);
	} catch {
		return agentDir;
	}
}

/** 逐条语义解析：展开 → 绝对性 → 必须是已存在目录 → realpath → 去重；无效条目告警并丢弃。 */
export function resolveExtraWritableDirs(entries: readonly string[], source: string): string[] {
	const resolved: string[] = [];
	const seen = new Set<string>();
	const agentDir = canonicalAgentDir();
	const paths = detectHost().paths; // 宿主的路径语义：Windows 上盘符与目录名拼写不敏感
	for (const raw of entries) {
		const expanded = expandHome(raw);
		if (!isAbsolute(expanded)) {
			reportConfigWarning(
				`sandbox: extraWritableDirs entry is not an absolute path: ${JSON.stringify(raw)} in ${source}, ignoring it`,
			);
			continue;
		}
		let canonical: string;
		try {
			if (!statSync(expanded).isDirectory()) throw new Error("not a directory");
			canonical = realpathSync.native(expanded);
		} catch {
			reportConfigWarning(
				`sandbox: extraWritableDirs entry is not an existing directory: ${JSON.stringify(expanded)} in ${source}, ignoring it`,
			);
			continue;
		}
		// 保护 pi 自己的 agent 目录：条目等于/包含/被包含于它时，受限模型可能改写
		// 全局 settings.json（下次启动即 danger-full-access）、AGENTS.md 或扩展。按仓库的
		// warn-don't-guess 风格只告警、保留该条目，绝不擅自丢弃。
		if (paths.isSameOrUnder(canonical, agentDir) || paths.isSameOrUnder(agentDir, canonical)) {
			reportConfigWarning(
				`sandbox: extraWritableDirs entry ${canonical} covers pi's agent dir (${agentDir}); a confined model could rewrite the sandbox config with it`,
			);
		}
		if (!seen.has(canonical)) {
			seen.add(canonical);
			resolved.push(canonical);
		}
	}
	return resolved;
}

/**
 * 解析同一命名空间里的 `extraWritableDirs`：缺省等价于 `[]` 且不告警；非数组或含非字符串
 * 元素 → 告警 + 空列表（绝不连坐核心配置的校验与 fail-safe）。逐条语义复用
 * `resolveExtraWritableDirs`。
 */
export function loadWritableDirs(raw: unknown, source: string): string[] {
	if (raw === undefined) return [];
	const entries = asStringArray(raw);
	if (entries === undefined) {
		reportConfigWarning(`sandbox: ${source} must be an array of path strings, ignoring extra writable dirs`);
		return [];
	}
	return resolveExtraWritableDirs(entries, source);
}

/**
 * 只读 global settings（`~/.pi/agent/settings.json` 的 `extensionSettings.pi-sandbox`）。
 * `projectTrusted: false` 保证项目级 `<cwd>/.pi/settings.json` 不被加载：项目目录对模型可写，
 * 把配置层留在那里等于把 mode / runnerCommand / 可写根的改写权交给模型。旧 `sandbox.json`
 * 与 `sandbox-writable.json` 不再读取，缺失或存在都静默忽略。
 */
export interface LoadSandboxConfigDeps {
	/** SettingsManager 的路径上下文；项目层始终不加载。缺省为当前进程 cwd。 */
	cwd?: string;
	/** 平台链所在的平台（注入点）；缺省为运行中的宿主。加载配置不探测 runner。 */
	platform?: NodeJS.Platform;
}

interface GlobalSandboxSettings {
	raw: Record<string, unknown>;
	coreSource: string;
	writableSource: string;
}

function readGlobalSandboxSettings(deps: LoadSandboxConfigDeps): GlobalSandboxSettings {
	const agentDir = getAgentDir();
	const settingsSource = join(agentDir, "settings.json");
	// Host settings diagnostics report non-syntax read/lock failures (and JSON syntax
	// errors); sandbox intentionally does not duplicate those warnings here.
	const manager = SettingsManager.create(deps.cwd ?? process.cwd(), agentDir, { projectTrusted: false });
	const raw = asRecord(settingsSection(manager.getGlobalSettings(), "pi-sandbox")) ?? {};
	return {
		raw,
		coreSource: `${settingsSource}#extensionSettings.pi-sandbox`,
		writableSource: `${settingsSource}#extensionSettings.pi-sandbox.extraWritableDirs`,
	};
}

function loadCoreConfig(raw: Record<string, unknown>, source: string, platform: NodeJS.Platform): SandboxConfig {
	const validated = validateSandboxConfig(raw, source);
	// 按 JSON 里的字面 true 判定：缺省或 false 都本就没有授权意图，不算被忽略。
	const ignoredWarning = fenceBackendFor(platform, validated.runnerCommand).toolStorageIgnoredWarning;
	if (raw.toolStorage === true && ignoredWarning !== undefined) reportConfigWarning(ignoredWarning);
	return validated;
}

export type SandboxConfigParts =
	| { ok: true; core: SandboxConfig; extraWritableDirs: string[] }
	| { ok: false; error: unknown; extraWritableDirs: string[] };

/**
 * 两个公开加载入口共享的编排：先解析可写根，再校验核心配置。核心失败被包装为
 * `{ ok: false }`，让调用方决定抛出还是 fail-safe 回落，同时不丢失已解析的可写根。
 */
export function loadSandboxConfigParts(deps: LoadSandboxConfigDeps = {}): SandboxConfigParts {
	let extraWritableDirs: string[] = [];
	try {
		const { raw, coreSource, writableSource } = readGlobalSandboxSettings(deps);
		extraWritableDirs = loadWritableDirs(raw.extraWritableDirs, writableSource);
		const core = loadCoreConfig(raw, coreSource, deps.platform ?? detectHost().platform);
		return { ok: true, core, extraWritableDirs };
	} catch (error) {
		return { ok: false, error, extraWritableDirs };
	}
}

export function loadSandboxConfig(deps: LoadSandboxConfigDeps = {}): SandboxConfig {
	const parts = loadSandboxConfigParts(deps);
	if (!parts.ok) throw parts.error;
	return { ...parts.core, extraWritableDirs: parts.extraWritableDirs };
}

let cachedConfig: SandboxConfig | undefined;

/**
 * 安全加载（fail-safe，I2）：核心配置校验错误回落默认配置（仍是受约束的 workspace-write），
 * 进程内缓存一次；首次调用的依赖项决定缓存内容。可写根在核心校验之前解析，因此核心字段回落
 * 时合法的 extraWritableDirs 仍会保留。
 */
export function getSandboxConfig(deps: LoadSandboxConfigDeps = {}): SandboxConfig {
	if (cachedConfig === undefined) {
		const parts = loadSandboxConfigParts(deps);
		if (parts.ok) {
			cachedConfig = { ...parts.core, extraWritableDirs: parts.extraWritableDirs };
		} else {
			reportConfigWarning(
				`sandbox: failed to load config, falling back to defaults (mode "${DEFAULT_SANDBOX_CONFIG.mode}"); valid extra writable roots from the same namespace were kept. Cause: ${parts.error instanceof Error ? parts.error.message : String(parts.error)}`,
			);
			// 失败隔离是双向的：核心字段坏了只回落它们自己，已解析的额外可写根仍保留；
			// 该列表的解析本身不 throw，绝不让一边的手误吞掉另一边的授权。
			cachedConfig = { ...DEFAULT_SANDBOX_CONFIG, extraWritableDirs: parts.extraWritableDirs };
		}
	}
	return cachedConfig;
}

export function resetSandboxConfigCache(): void {
	cachedConfig = undefined;
}
