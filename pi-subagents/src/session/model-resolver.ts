/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- Pi SDK types are not fully exported; see upstream Pi SDK for type improvements */
/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 *
 * Scoring, best-candidate selection and list formatting come from `@yandy0725/pi-shared/model`;
 * this file keeps caller policy (available model set, registry lookup after exact matching,
 * blank-query rejection and error wording).
 */
import { findBestModelMatch, formatModelList, formatModelRef } from "@yandy0725/pi-shared/model";

export interface ModelEntry {
	id: string;
	name: string;
	provider: string;
}

export interface ModelRegistry {
	find(provider: string, modelId: string): any;
	getAll(): any[];
	getAvailable?(): any[];
}

/** Successful model resolution — `model` is the resolved or inherited model instance. */
export interface ModelResolutionResult {
	model: any;
	error?: undefined;
}

/** Failed model resolution when the model was user-specified (params) — surface the error. */
export interface ModelResolutionError {
	model?: undefined;
	error: string;
}

/** Discriminated union returned by `resolveInvocationModel`. */
export type ModelResolution = ModelResolutionResult | ModelResolutionError;

/**
 * Resolve the effective model for an agent invocation.
 *
 * Encapsulates the three-branch fallback policy used in `Agent.execute`:
 * 1. No `modelInput` → inherit `parentModel`.
 * 2. `modelInput` resolves → return the resolved model.
 * 3. `modelInput` fails:
 *    - `modelFromParams` true  → return `{ error }` so the caller can surface it.
 *    - `modelFromParams` false → silent fallback to `parentModel`.
 */
export function resolveInvocationModel(
	parentModel: unknown,
	modelInput: string | undefined,
	modelFromParams: boolean,
	registry: ModelRegistry,
): ModelResolution {
	if (!modelInput) return { model: parentModel };
	const resolved = resolveModel(modelInput, registry);
	if (typeof resolved !== "string") return { model: resolved };
	if (modelFromParams) return { error: resolved };
	return { model: parentModel };
}

/**
 * Resolve a model string to a Model instance.
 * Tries exact match first ("provider/modelId"), then fuzzy match against all available models.
 * Returns the Model on success, or an error message string on failure.
 */
export function resolveModel(input: string, registry: ModelRegistry): any | string {
	// Available models (those with auth configured)
	const all = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];

	// 空查询会让 substring/every 判定对每个模型恒真，从而任意命中第一个模型；显式拒绝。
	if (input.trim() === "") {
		return noMatchError(input, all);
	}
	const availableSet = new Set(all.map((m) => formatModelRef(m).toLowerCase()));

	// 1. Exact match: "provider/modelId" — only if available (has auth)
	const slashIdx = input.indexOf("/");
	if (slashIdx !== -1) {
		const provider = input.slice(0, slashIdx);
		const modelId = input.slice(slashIdx + 1);
		if (availableSet.has(input.toLowerCase())) {
			const found = registry.find(provider, modelId);
			if (found) return found;
		}
	}

	// 2. Fuzzy match against available models (the shared helper lowercases but does not trim for the caller)
	const bestMatch = findBestModelMatch(input, all);
	if (bestMatch) {
		const found = registry.find(bestMatch.provider, bestMatch.id);
		if (found) return found;
	}

	// 3. No match — list available models
	return noMatchError(input, all);
}

function noMatchError(input: string, all: ModelEntry[]): string {
	return `Model not found: "${input}".\n\nAvailable models:\n${formatModelList(all)}`;
}
