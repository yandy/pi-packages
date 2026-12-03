import { CACHE_FULL_HIT } from "./cache";
import { median, nearestRank, ratio } from "./stats";
import type { Step } from "./steps";
import { qualifiedTps } from "./timing";

export interface PromptBucket {
	min: number;
	max: number | null;
	label: string;
}

/** Prompt-size bands, left-closed and right-open. */
export const PROMPT_BUCKETS: readonly PromptBucket[] = [
	{ min: 0, max: 25_000, label: "< 25k" },
	{ min: 25_000, max: 50_000, label: "25k–50k" },
	{ min: 50_000, max: 100_000, label: "50k–100k" },
	{ min: 100_000, max: 200_000, label: "100k–200k" },
	{ min: 200_000, max: null, label: "≥ 200k" },
];

const LAST_BUCKET: PromptBucket = PROMPT_BUCKETS[PROMPT_BUCKETS.length - 1] as PromptBucket;

export function bucketOf(prompt: number): PromptBucket {
	for (const bucket of PROMPT_BUCKETS) {
		if (bucket.max !== null && prompt < bucket.max) return bucket;
	}
	return LAST_BUCKET;
}

export interface SpeedStats {
	requests: number;
	output: number;
	modelMs: number;
	/** Σoutput ÷ Σmodel time over the group; null without output. */
	weightedTps: number | null;
	/** Over the requests with at least 256 output tokens; null without such a request. */
	medianTps: number | null;
	medianModelMs: number | null;
	p95ModelMs: number | null;
}

export interface SpeedReport {
	sample: number;
	byModel: Array<{ model: string } & SpeedStats>;
	byPromptBucket: Array<{ bucket: PromptBucket } & SpeedStats>;
	byCacheState: { hit: SpeedStats | null; miss: SpeedStats | null };
}

/** A request counts as a sample only with usage and a finite, positive model duration. */
export function inSpeedSample(step: Step): boolean {
	return (
		step.actual !== undefined && step.durationMs !== undefined && Number.isFinite(step.durationMs) && step.durationMs > 0
	);
}

function nonNull<T>(value: T | null | undefined): value is T {
	return value !== null && value !== undefined;
}

export function speedStatsOf(steps: readonly Step[]): SpeedStats | null {
	const sample = steps.filter(inSpeedSample);
	if (sample.length === 0) return null;
	const output = sample.reduce((sum, step) => sum + (step.actual?.output ?? 0), 0);
	const modelMs = sample.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
	const durations = sample.map((step) => step.durationMs).filter(nonNull);
	const qualified = sample.map(qualifiedTps).filter(nonNull);
	return {
		requests: sample.length,
		output,
		modelMs,
		weightedTps: output > 0 ? ratio(output, modelMs / 1000) : null,
		medianTps: qualified.length > 0 ? median(qualified) : null,
		medianModelMs: median(durations),
		p95ModelMs: nearestRank(durations, 0.95),
	};
}

function groupBy<K>(groups: Map<K, Step[]>, key: K, step: Step): void {
	const list = groups.get(key);
	if (list === undefined) groups.set(key, [step]);
	else list.push(step);
}

/** Break the request sample down by model, prompt size and whether the prefix cache held. */
export function computeSpeed(args: { steps: readonly Step[] }): SpeedReport {
	const sample = args.steps.filter(inSpeedSample);
	const models = new Map<string, Step[]>();
	const buckets = new Map<string, Step[]>();
	const hit: Step[] = [];
	const miss: Step[] = [];
	for (const step of sample) {
		groupBy(models, step.model ?? "", step);
		if (step.actual === undefined) continue;
		groupBy(buckets, bucketOf(step.actual.prompt).label, step);
		if (step.prefixCache !== undefined) (step.prefixCache.retention >= CACHE_FULL_HIT ? hit : miss).push(step);
	}
	const byModel = [...models].flatMap(([model, group]) => {
		const stats = speedStatsOf(group);
		return stats === null ? [] : [{ model, ...stats }];
	});
	const byPromptBucket = PROMPT_BUCKETS.flatMap((bucket) => {
		const stats = speedStatsOf(buckets.get(bucket.label) ?? []);
		return stats === null ? [] : [{ bucket, ...stats }];
	});
	return {
		sample: sample.length,
		byModel,
		byPromptBucket,
		byCacheState: { hit: speedStatsOf(hit), miss: speedStatsOf(miss) },
	};
}
