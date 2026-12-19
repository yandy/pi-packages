// Runtime holder for pi-subagents settings extracted from the host-merged
// global/project settings.json snapshot. This module performs no file I/O and
// never writes settings.

import { asInteger, asRecord, asString, sanitizeFields, settingsSection } from "@yandy0725/pi-shared/settings";
import { MODEL_TIERS, type ModelTierMap } from "./config/model-tiers";

export interface SubagentsSettings {
	maxConcurrent?: number;
	/**
	 * 0 = unlimited — the extension's single source of truth for that convention:
	 * `normalizeMaxTurns()` in turn-limits.ts treats 0 → `undefined`, and the
	 * settings summary displays `unlimited`.
	 */
	defaultMaxTurns?: number;
	/** Default wall-clock timeout in seconds for spawned agents. 0 = unlimited. */
	defaultTimeoutSeconds?: number;
	graceTurns?: number;
	/**
	 * Capability/cost tier → real model mapping for the subagent tool's per-call
	 * `model` aliases and parameter descriptions. Tier names are fixed
	 * (`fast` | `standard` | `advanced`); values accept anything `resolveModel`
	 * understands (e.g. "provider/modelId" or a fuzzy name like "haiku").
	 */
	modelTiers?: ModelTierMap;
}

/** Emit callback — a subset of `pi.events.emit` to keep helpers testable. */
export type SettingsEmit = (event: string, payload: unknown) => void;

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_GRACE_TURNS = 5;

// Sanity ceilings prevent hand-edited settings from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents).
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const MAX_TIMEOUT_SECONDS_CEILING = 86_400;
const GRACE_TURNS_CEILING = 1_000;

/**
 * Owns the in-memory settings values after the first host settings snapshot.
 * The host owns merging, parsing and persistence of global/project layers.
 */
export class SettingsManager {
	private _defaultMaxTurns: number | undefined = undefined;
	private _defaultTimeoutSeconds: number | undefined = undefined;
	private _graceTurns: number = DEFAULT_GRACE_TURNS;
	private _maxConcurrent: number = DEFAULT_MAX_CONCURRENT;
	private _modelTiers: ModelTierMap = {};

	private readonly emit: SettingsEmit;
	private readonly onMaxConcurrentChanged: (() => void) | undefined;

	constructor(deps: { emit: SettingsEmit; onMaxConcurrentChanged?: () => void }) {
		this.emit = deps.emit;
		this.onMaxConcurrentChanged = deps.onMaxConcurrentChanged;
	}

	// ── defaultMaxTurns: 0 or undefined → unlimited (undefined); else max(1, n) ──

	get defaultMaxTurns(): number | undefined {
		return this._defaultMaxTurns;
	}

	set defaultMaxTurns(n: number | undefined) {
		if (n == null || n === 0) {
			this._defaultMaxTurns = undefined;
		} else {
			this._defaultMaxTurns = Math.max(1, n);
		}
	}

	// ── defaultTimeoutSeconds: 0 or undefined → unlimited (undefined); else max(1, n) ──

	get defaultTimeoutSeconds(): number | undefined {
		return this._defaultTimeoutSeconds;
	}

	set defaultTimeoutSeconds(n: number | undefined) {
		if (n == null || n === 0) {
			this._defaultTimeoutSeconds = undefined;
		} else {
			this._defaultTimeoutSeconds = Math.max(1, n);
		}
	}

	// ── graceTurns: minimum 1 ──

	get graceTurns(): number {
		return this._graceTurns;
	}

	set graceTurns(n: number) {
		this._graceTurns = Math.max(1, n);
	}

	// ── maxConcurrent: minimum 1 ──

	get maxConcurrent(): number {
		return this._maxConcurrent;
	}

	set maxConcurrent(n: number) {
		this._maxConcurrent = Math.max(1, n);
	}

	// ── modelTiers: tier → real model map for tool alias resolution and descriptions ──

	get modelTiers(): ModelTierMap {
		return this._modelTiers;
	}

	/**
	 * Apply the validated `pi-subagents` section of a host settings snapshot,
	 * then emit `subagents:settings_loaded` with the parsed settings.
	 */
	load(hostSettings: unknown): SubagentsSettings {
		const parsed = loadSettings(hostSettings);
		if (parsed.maxConcurrent !== undefined) {
			this.maxConcurrent = parsed.maxConcurrent;
			this.onMaxConcurrentChanged?.();
		}
		if (parsed.defaultMaxTurns !== undefined) this.defaultMaxTurns = parsed.defaultMaxTurns;
		if (parsed.defaultTimeoutSeconds !== undefined) {
			this.defaultTimeoutSeconds = parsed.defaultTimeoutSeconds;
		}
		if (parsed.graceTurns !== undefined) this.graceTurns = parsed.graceTurns;
		this._modelTiers = parsed.modelTiers ? { ...parsed.modelTiers } : {};
		this.emit("subagents:settings_loaded", { settings: parsed });
		return parsed;
	}
}

/** Extract and validate `extensionSettings.pi-subagents` from a host snapshot. */
export function loadSettings(hostSettings: unknown): SubagentsSettings {
	return sanitizeFields<SubagentsSettings>(settingsSection(hostSettings, "pi-subagents"), {
		maxConcurrent: (value) => asInteger(value, { min: 1, max: MAX_CONCURRENT_CEILING }),
		defaultMaxTurns: (value) => asInteger(value, { min: 0, max: MAX_TURNS_CEILING }),
		defaultTimeoutSeconds: (value) => asInteger(value, { min: 0, max: MAX_TIMEOUT_SECONDS_CEILING }),
		graceTurns: (value) => asInteger(value, { min: 1, max: GRACE_TURNS_CEILING }),
		modelTiers: sanitizeModelTiers,
	});
}

/**
 * Keep only known tier names with non-empty string values (trimmed).
 * Returns `undefined` when nothing survives — an empty map is the same as
 * "not configured" everywhere else.
 */
function sanitizeModelTiers(raw: unknown): ModelTierMap | undefined {
	const source = asRecord(raw);
	if (!source) return undefined;
	const out: ModelTierMap = {};
	for (const tier of MODEL_TIERS) {
		const trimmed = asString(source[tier])?.trim();
		if (trimmed) out[tier] = trimmed;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}
