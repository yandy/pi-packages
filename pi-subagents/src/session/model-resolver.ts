/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- Pi SDK types are not fully exported; see upstream Pi SDK for type improvements */
/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 *
 * 打分、最佳候选与列表格式化来自 `@yandy0725/pi-shared/model`；本文件只保留调用方策略
 * （可用模型集、精确匹配后的 registry 回查、空查询拒绝、错误文案）。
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

	// 2. Fuzzy match against available models（共享实现内部只做 lowercase，不替调用方 trim）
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
