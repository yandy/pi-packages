/**
 * Shared descriptive statistics for the per-request metrics. Non-finite samples are dropped
 * before anything is computed, so a malformed duration can never surface as NaN.
 */
export const MIN_TPS_OUTPUT_TOKENS = 256;

function finite(values: readonly number[]): number[] {
	return values.filter((value) => Number.isFinite(value));
}

/** Median: the mean of the two middle samples when the count is even; null without samples. */
export function median(values: readonly number[]): number | null {
	const sorted = finite(values).sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length === 0) return null;
	if (sorted.length % 2 === 1) return sorted[middle] ?? null;
	const lower = sorted[middle - 1];
	const upper = sorted[middle];
	return lower === undefined || upper === undefined ? null : (lower + upper) / 2;
}

/** Nearest-rank quantile on the ascending samples: `sorted[ceil(n * quantile) - 1]`. */
export function nearestRank(values: readonly number[], quantile: number): number | null {
	const sorted = finite(values).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * quantile) - 1));
	return sorted[index] ?? null;
}

export function mean(values: readonly number[]): number | null {
	const samples = finite(values);
	if (samples.length === 0) return null;
	return samples.reduce((sum, value) => sum + value, 0) / samples.length;
}

/** The quotient only when the denominator is finite and positive; null otherwise. */
export function ratio(numerator: number, denominator: number): number | null {
	if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
	return numerator / denominator;
}
