/**
 * model-tiers.ts — Capability/cost tier vocabulary for subagent model selection.
 *
 * Users map tiers to real model references under `extensionSettings.pi-subagents.modelTiers`
 * in global/project `settings.json`.
 * The subagent tool's per-call `model` parameter accepts those tier names as
 * aliases; spawn configuration resolves one mapping before real model resolution.
 * Frontmatter and cross-extension service model values remain real model references.
 */

export const MODEL_TIERS = ["fast", "standard", "advanced"] as const;

export type ModelTier = (typeof MODEL_TIERS)[number];

/** Partial tier → model mapping as configured in `settings.json`. */
export type ModelTierMap = Partial<Record<ModelTier, string>>;

/** Case-insensitively map a complete input value to a canonical tier. */
export function normalizeModelTier(value: unknown): ModelTier | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	return (MODEL_TIERS as readonly string[]).includes(lower) ? (lower as ModelTier) : undefined;
}

/** Successful resolution — `model` is the configured model reference, not a Model instance. */
export interface ModelTierResolutionResult {
	model: string;
	error?: undefined;
}

/** Failed resolution: unknown tier name or no usable mapping configured for a known tier. */
export interface ModelTierResolutionError {
	model?: undefined;
	error: string;
}

export type ModelTierResolution = ModelTierResolutionResult | ModelTierResolutionError;

const SETTINGS_HINT =
	"Configure it under extensionSettings.pi-subagents.modelTiers in global or project settings.json ($PI_CODING_AGENT_DIR/settings.json or <cwd>/.pi/settings.json)";

/** Resolve a tier name to its configured real-model reference without resolving that reference. */
export function resolveModelTier(input: unknown, tiers: ModelTierMap | undefined): ModelTierResolution {
	const tier = normalizeModelTier(input);
	if (!tier) {
		return {
			error: `Unknown model tier: "${String(input)}". Valid tiers: ${MODEL_TIERS.join(", ")}.`,
		};
	}

	const configured = tiers?.[tier];
	const model = typeof configured === "string" ? configured.trim() : "";
	if (!model) {
		return {
			error: `Model tier "${tier}" is not configured. ${SETTINGS_HINT}, e.g. {"extensionSettings":{"pi-subagents":{"modelTiers":{"${tier}":"provider/modelId"}}}}.`,
		};
	}

	return { model };
}

/** LLM-facing intent of each tier — mirrors the README table. */
export const MODEL_TIER_INTENTS: Record<ModelTier, string> = {
	fast: "cheapest, fastest, least capable",
	standard: "balanced default",
	advanced: "most capable, most expensive",
};

/**
 * When a tier is the right choice — the trigger condition, paired with
 * `MODEL_TIER_INTENTS` in the subagent tool's guidelines. Static vocabulary:
 * it names no configured model, so it stays out of the parameter description.
 */
export const MODEL_TIER_USE_FOR: Record<ModelTier, string> = {
	fast: "mechanical, high-volume subtasks (searches, sweeps, simple edits) where a small model suffices",
	standard: "everyday work that does not need the strongest model",
	advanced: "hard reasoning, large refactors, or work where a weaker model would fail",
};
