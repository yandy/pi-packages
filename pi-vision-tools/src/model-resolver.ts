import type { Model } from "@earendil-works/pi-ai";
import { findBestModelMatch, formatModelList } from "@yandy0725/pi-shared/model";

/**
 * Structural subset of the pi model registry the resolver needs.
 * Kept structural (not the `ModelRegistry` class) so tests can fake it.
 */
export interface VisionModelRegistry {
	find(provider: string, id: string): Model<any> | undefined;
	getAll(): Model<any>[];
	getAvailable?(): Model<any>[];
}

function hasImageInput(model: Model<any>): boolean {
	return Array.isArray(model.input) && model.input.includes("image");
}

function visionList(models: Model<any>[]): string {
	return formatModelList(models);
}

function cannotAcceptImages(input: string, vision: Model<any>[]): string {
	return `Model "${input}" does not support image input.\n\nAvailable vision models:\n${visionList(vision)}`;
}

/** Error returned when no vision model is configured at all. */
export const VISION_MODEL_NOT_CONFIGURED_MESSAGE =
	"Vision model not configured. Set extensionSettings.pi-vision-tools.model in settings.json, then run /reload.";

/**
 * Resolve a configured model string to a Model instance.
 *
 * Accepts "provider/modelId" (exact, when available with auth) or a fuzzy name
 * ("haiku", "qwen vl", "provider haiku"). Only models with image input are eligible.
 * Returns the Model on success, or an error message string on failure.
 */
export function resolveModel(input: string, registry: VisionModelRegistry): Model<any> | string {
	const query = input.trim().toLowerCase();
	if (!query) {
		return VISION_MODEL_NOT_CONFIGURED_MESSAGE;
	}

	// Available models (those with auth configured)
	const all = registry.getAvailable?.() ?? registry.getAll();
	const vision = all.filter(hasImageInput);

	// 1. Exact match: "provider/modelId" — only if available (has auth)
	const slashIdx = query.indexOf("/");
	if (slashIdx !== -1) {
		const provider = query.slice(0, slashIdx);
		const id = query.slice(slashIdx + 1);
		const exact = all.find((m) => m.provider.toLowerCase() === provider && m.id.toLowerCase() === id);
		if (exact) {
			if (!hasImageInput(exact)) return cannotAcceptImages(input, vision);
			return registry.find(exact.provider, exact.id) ?? exact;
		}
	}

	// 2. Fuzzy match against vision-capable models (the shared helper lowercases; trimming happens above)
	const best = findBestModelMatch(query, vision);
	if (best) return registry.find(best.provider, best.id) ?? best;

	// 3. A fuzzy hit on a text-only model deserves a clearer error than "not found"
	const textOnlyMatch = findBestModelMatch(
		query,
		all.filter((m) => !hasImageInput(m)),
	);
	if (textOnlyMatch) {
		return cannotAcceptImages(input, vision);
	}

	// 4. No match — list the available vision models
	if (vision.length === 0) {
		return "No vision-capable model is available (none has image input or auth configured).";
	}
	return `Model not found: "${input}".\n\nAvailable vision models:\n${visionList(vision)}`;
}
