import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { asRecord, asStringArray, settingsSection } from "@yandy0725/pi-shared/settings";
import { chainFor } from "./backends";
import { reportConfigWarning } from "./config-warnings";
import { detectHost } from "./host";
import { canonicalPath, isSandboxMode, type SandboxMode } from "./policy";
import { projectConfigDir } from "./protected";

/** Shared fields read from `extensionSettings.pi-sandbox`; no runner protocol is part of this config. */
export interface SandboxConfig {
	mode: SandboxMode;
	/** Positive finite timeout for each host/request probe. */
	probeTimeoutMs: number;
	/** Whether detected POSIX built-in tool storage may be granted in workspace-write mode. */
	toolStorage: boolean;
	/** Existing absolute directories, home-expanded, canonicalized, and deduplicated. */
	extraWritableDirs: string[];
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
	mode: "workspace-write",
	probeTimeoutMs: 5000,
	toolStorage: true,
	extraWritableDirs: [],
};

function warnAboutIgnoredRunnerFields(raw: Record<string, unknown>, source: string): void {
	const hasRunnerCommand = Object.hasOwn(raw, "runnerCommand") && raw.runnerCommand != null;
	const hasFailureSignatures =
		Object.hasOwn(raw, "runnerFailureSignatures") && raw.runnerFailureSignatures != null;
	if (!hasRunnerCommand && !hasFailureSignatures) return;
	reportConfigWarning(
		`sandbox: ${source}: runnerCommand and runnerFailureSignatures are not supported by pi-sandbox-mxc; both fields are ignored and no custom runner is executed`,
	);
}

/** Validate shared core fields. Runner fields are only inspected for presence and never shape-validated. */
export function validateSandboxConfig(raw: Record<string, unknown>, source: string): SandboxConfig {
	warnAboutIgnoredRunnerFields(raw, source);

	let mode: SandboxMode = DEFAULT_SANDBOX_CONFIG.mode;
	if (raw.mode !== undefined) {
		if (isSandboxMode(raw.mode)) mode = raw.mode;
		else {
			reportConfigWarning(
				`sandbox: invalid mode ${JSON.stringify(raw.mode)} in ${source}, falling back to "${DEFAULT_SANDBOX_CONFIG.mode}"`,
			);
		}
	}

	let probeTimeoutMs = DEFAULT_SANDBOX_CONFIG.probeTimeoutMs;
	const rawProbeTimeoutMs = raw.probeTimeoutMs;
	if (rawProbeTimeoutMs !== undefined && rawProbeTimeoutMs !== null) {
		if (
			typeof rawProbeTimeoutMs === "number" &&
			Number.isFinite(rawProbeTimeoutMs) &&
			rawProbeTimeoutMs > 0
		) {
			probeTimeoutMs = rawProbeTimeoutMs;
		} else {
			reportConfigWarning(
				`sandbox: invalid probeTimeoutMs in ${source}, falling back to ${DEFAULT_SANDBOX_CONFIG.probeTimeoutMs}`,
			);
		}
	}

	let toolStorage = DEFAULT_SANDBOX_CONFIG.toolStorage;
	if (raw.toolStorage !== undefined) {
		if (typeof raw.toolStorage === "boolean") toolStorage = raw.toolStorage;
		else {
			reportConfigWarning(
				`sandbox: invalid toolStorage ${JSON.stringify(raw.toolStorage)} in ${source}, falling back to ${DEFAULT_SANDBOX_CONFIG.toolStorage}`,
			);
		}
	}

	return {
		mode,
		probeTimeoutMs,
		toolStorage,
		// Writable roots are resolved separately so core validation cannot discard valid roots.
		extraWritableDirs: [],
	};
}

/** Expand only `~`, `~/…`, and `~\\…`; other tilde forms remain ordinary paths. */
function expandHome(entry: string): string {
	if (entry === "~") return homedir();
	if (entry.startsWith("~/") || entry.startsWith("~\\")) return join(homedir(), entry.slice(2));
	return entry;
}

function canonicalAgentDir(): string {
	const agentDir = resolvePath(getAgentDir());
	try {
		return realpathSync.native(agentDir);
	} catch {
		return agentDir;
	}
}

/** Resolve each root independently: expand, require an existing absolute directory, canonicalize, deduplicate. */
export function resolveExtraWritableDirs(entries: readonly string[], source: string): string[] {
	const resolved: string[] = [];
	const seen = new Set<string>();
	const agentDir = canonicalAgentDir();
	const paths = detectHost().paths;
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
		// Retain the explicitly configured root, but make the settings-rewrite risk visible.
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

/** A malformed roots value affects only roots; individual invalid entries are warn-and-ignore. */
export function loadWritableDirs(raw: unknown, source: string): string[] {
	if (raw === undefined) return [];
	const entries = asStringArray(raw);
	if (entries === undefined) {
		reportConfigWarning(`sandbox: ${source} must be an array of path strings, ignoring extra writable dirs`);
		return [];
	}
	return resolveExtraWritableDirs(entries, source);
}

export interface LoadSandboxConfigDeps {
	cwd?: string;
	/** Selects host mechanism facts without probing; defaults to the running host. */
	platform?: NodeJS.Platform;
	/** Host trust verdict for this project; missing or false disables its settings layer. */
	projectTrusted?: boolean;
	/** Whether the selected backend can protect the project configuration root. */
	projectLayerAllowed?: boolean;
	/** Selected backend name used only to explain an ignored project layer. */
	runnerKind?: string;
}

interface ResolvedSandboxSettings {
	raw: Record<string, unknown>;
	coreSource: string;
	writableSource: string;
}

/** Empty project namespaces neither trigger selection nor produce warnings. */
function hasExplicitProjectNamespace(manager: SettingsManager): boolean {
	const section = settingsSection(manager.getProjectSettings(), "pi-sandbox");
	if (section === undefined) return false;
	const record = asRecord(section);
	return record === undefined || Object.keys(record).length > 0;
}

function readSandboxSettings(deps: LoadSandboxConfigDeps): ResolvedSandboxSettings {
	const agentDir = getAgentDir();
	const settingsSource = join(agentDir, "settings.json");
	const projectDir = deps.cwd === undefined ? null : projectConfigDir(deps.cwd);
	const projectTrusted = deps.projectTrusted === true && projectDir !== null;
	const manager = SettingsManager.create(deps.cwd ?? process.cwd(), agentDir, { projectTrusted });
	// Global settings always come from the host API. Project trust is false unless explicitly proven.
	const globalRaw = asRecord(settingsSection(manager.getGlobalSettings(), "pi-sandbox")) ?? {};
	const projectPresent = projectTrusted && hasExplicitProjectNamespace(manager);
	const projectAccepted = projectPresent && deps.projectLayerAllowed === true;
	const projectSettingsSource = projectDir === null ? undefined : join(projectDir, "settings.json");

	if (projectPresent && !projectAccepted) {
		reportConfigWarning(
			`sandbox: project extensionSettings.pi-sandbox in ${projectSettingsSource} ignored: selected runner "${deps.runnerKind ?? "unknown"}" cannot protect ${projectDir}; global settings remain in effect`,
		);
	}

	const raw = projectAccepted ? (asRecord(settingsSection(manager.getSettings(), "pi-sandbox")) ?? {}) : globalRaw;
	const globalCoreSource = `${settingsSource}#extensionSettings.pi-sandbox`;
	const globalWritableSource = `${settingsSource}#extensionSettings.pi-sandbox.extraWritableDirs`;
	if (!projectAccepted || projectSettingsSource === undefined) {
		return { raw, coreSource: globalCoreSource, writableSource: globalWritableSource };
	}
	const projectCoreSource = `${projectSettingsSource}#extensionSettings.pi-sandbox`;
	return {
		raw,
		coreSource: `${globalCoreSource} merged with ${projectCoreSource}`,
		writableSource: `${globalWritableSource} merged with ${projectCoreSource}.extraWritableDirs`,
	};
}

const projectPresenceCache = new Map<string, boolean>();

/** Inspect project namespace presence only; its values remain unvalidated until the layer is accepted. */
export function hasProjectSandboxConfig(deps: { cwd: string; projectTrusted?: boolean }): boolean {
	if (deps.projectTrusted !== true || projectConfigDir(deps.cwd) === null) return false;
	const key = canonicalPath(deps.cwd);
	const cached = projectPresenceCache.get(key);
	if (cached !== undefined) return cached;
	const manager = SettingsManager.create(deps.cwd, getAgentDir(), { projectTrusted: true });
	const present = hasExplicitProjectNamespace(manager);
	projectPresenceCache.set(key, present);
	return present;
}

function loadCoreConfig(raw: Record<string, unknown>, source: string, platform: NodeJS.Platform): SandboxConfig {
	const validated = validateSandboxConfig(raw, source);
	// Literal true expresses an authorization intent that a backend may be unable to honor.
	const ignoredWarning = chainFor(platform)[0]?.toolStorageIgnoredWarning;
	if (raw.toolStorage === true && ignoredWarning !== undefined) reportConfigWarning(ignoredWarning);
	return validated;
}

export type SandboxConfigParts =
	| { ok: true; core: SandboxConfig; extraWritableDirs: string[] }
	| { ok: false; error: unknown; extraWritableDirs: string[] };

/** Parse roots before core fields so a core failure retains every valid root from the same namespace. */
export function loadSandboxConfigParts(deps: LoadSandboxConfigDeps = {}): SandboxConfigParts {
	let extraWritableDirs: string[] = [];
	try {
		const { raw, coreSource, writableSource } = readSandboxSettings(deps);
		extraWritableDirs = loadWritableDirs(raw.extraWritableDirs, writableSource);
		const core = loadCoreConfig(raw, coreSource, deps.platform ?? detectHost().platform);
		return { ok: true, core, extraWritableDirs };
	} catch (error) {
		return { ok: false, error, extraWritableDirs };
	}
}

/** Strict loading primitive; extension-facing cached entry points below apply the fail-safe policy. */
export function loadSandboxConfig(deps: LoadSandboxConfigDeps = {}): SandboxConfig {
	const parts = loadSandboxConfigParts(deps);
	if (!parts.ok) throw parts.error;
	return { ...parts.core, extraWritableDirs: parts.extraWritableDirs };
}

let cachedConfig: SandboxConfig | undefined;
const workspaceConfigCache = new Map<string, SandboxConfig>();

function failSafeWorkspaceConfig(parts: Extract<SandboxConfigParts, { ok: false }>): SandboxConfig {
	// No unexpected core error may turn a trustworthy write prohibition into workspace-write.
	reportConfigWarning(
		`sandbox: failed to load config, falling back to read-only; valid extra writable roots from the same namespace were kept as configuration values. Cause: ${parts.error instanceof Error ? parts.error.message : String(parts.error)}`,
	);
	return { ...DEFAULT_SANDBOX_CONFIG, mode: "read-only", extraWritableDirs: parts.extraWritableDirs };
}

export interface WorkspaceSandboxConfigDeps extends LoadSandboxConfigDeps {
	cwd: string;
	projectTrusted: boolean;
	projectLayerAllowed: boolean;
}

/** Cache each distinct cwd/trust/capability combination independently. */
export function getWorkspaceSandboxConfig(deps: WorkspaceSandboxConfigDeps): SandboxConfig {
	const key = `${canonicalPath(deps.cwd)}|${deps.projectTrusted}|${deps.projectLayerAllowed}`;
	const cached = workspaceConfigCache.get(key);
	if (cached !== undefined) return cached;
	const parts = loadSandboxConfigParts(deps);
	const config = parts.ok
		? { ...parts.core, extraWritableDirs: parts.extraWritableDirs }
		: failSafeWorkspaceConfig(parts);
	workspaceConfigCache.set(key, config);
	return config;
}

export interface GlobalSandboxConfigDeps {
	/** Selects host mechanism facts without probing; defaults to the running host. */
	platform?: NodeJS.Platform;
}

/** Safe global-only entry point; project selectors are neither accepted nor forwarded. */
export function getSandboxConfig(deps: GlobalSandboxConfigDeps = {}): SandboxConfig {
	if (cachedConfig === undefined) {
		const parts = loadSandboxConfigParts({ platform: deps.platform, projectTrusted: false });
		cachedConfig = parts.ok
			? { ...parts.core, extraWritableDirs: parts.extraWritableDirs }
			: failSafeWorkspaceConfig(parts);
	}
	return cachedConfig;
}

export function resetSandboxConfigCache(): void {
	cachedConfig = undefined;
	workspaceConfigCache.clear();
	projectPresenceCache.clear();
}
