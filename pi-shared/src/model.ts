/**
 * Pure model matching helpers shared by workspace extensions.
 *
 * No host runtime imports and no cross-call state: provider policy (availability, auth,
 * image input) and error wording stay with the caller. Callers keep owning their own
 * normalization order, exact `provider/id` registry lookups and fallbacks.
 */

export interface ModelDescriptor {
	id: string;
	name: string;
	provider: string;
}

/** `${provider}/${id}` — the canonical reference used in lists and exact-match checks. */
export function formatModelRef(model: Pick<ModelDescriptor, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/** Indented `provider/id` lines sorted by that full reference; the input array is not mutated. */
export function formatModelList(models: readonly ModelDescriptor[]): string {
	return models
		.map((model) => `  ${formatModelRef(model)}`)
		.sort()
		.join("\n");
}

/**
 * Best-scoring match for a free-form query, or `undefined` when no candidate scores >= 20.
 *
 * The query is lowercased here but never trimmed — trim semantics stay with the caller.
 * Blank queries return `undefined` explicitly: `includes("")` and `every()` on the empty
 * split result would otherwise make the first candidate match any whitespace-only input.
 */
export function findBestModelMatch<T extends ModelDescriptor>(query: string, models: readonly T[]): T | undefined {
	const lowered = query.toLowerCase();
	if (lowered.trim() === "") return undefined;

	let best: T | undefined;
	let bestScore = 0;

	for (const model of models) {
		const score = scoreModel(lowered, model);
		// Strict `>` keeps the first candidate from the caller's order on a tie.
		if (score > bestScore) {
			bestScore = score;
			best = model;
		}
	}

	return bestScore >= 20 ? best : undefined;
}

/**
 * Score: exact id / full ref 100, id or full ref substring `60 + query/id * 30`,
 * display-name substring `40 + query/name * 20`, every query part present somewhere 20.
 */
function scoreModel(query: string, model: ModelDescriptor): number {
	const id = model.id.toLowerCase();
	const name = model.name.toLowerCase();
	const full = formatModelRef(model).toLowerCase();

	if (id === query || full === query) return 100;
	if (id.includes(query) || full.includes(query)) return 60 + (query.length / id.length) * 30;
	if (name.includes(query)) return 40 + (query.length / name.length) * 20;
	const parts = query.split(/[\s\-/]+/);
	if (parts.every((part) => id.includes(part) || name.includes(part) || model.provider.toLowerCase().includes(part))) {
		return 20;
	}
	return 0;
}
