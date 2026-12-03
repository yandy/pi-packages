import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { InsightEvent } from "./events";
import type { ReplayedSystem } from "./replay";
import { ratio } from "./stats";
import type { PrefixCacheCause, PrefixCacheSample, Step } from "./steps";
import { assistantRequests } from "./timing";

/** A retention at or above this share counts as a full hit. */
export const CACHE_FULL_HIT = 0.95;
/** A retention below this share counts as a miss rather than a partial hit. */
export const CACHE_MISS = 0.05;
/** A request becomes a cache event only when at least this many reusable tokens were missed. */
export const CACHE_EVENT_MIN_LOST_TOKENS = 1024;
/** An idle gap of this length before a request is offered as a cause. */
export const CACHE_IDLE_HINT_MS = 300_000;
/** Rows the report renders for the event list; the rest are counted as truncated. */
export const CACHE_EVENT_ROW_LIMIT = 50;

export type PrefixCacheBand = "full" | "partial" | "miss";

export function bandOf(retention: number): PrefixCacheBand {
	if (retention >= CACHE_FULL_HIT) return "full";
	if (retention < CACHE_MISS) return "miss";
	return "partial";
}

export function isCacheEvent(sample: PrefixCacheSample): boolean {
	return sample.retention < CACHE_FULL_HIT && sample.lost >= CACHE_EVENT_MIN_LOST_TOKENS;
}

export interface PrefixCacheEvent {
	stepIndex: number;
	referenceIndex: number;
	sample: PrefixCacheSample;
}

export interface PrefixCacheModelRow {
	/** `provider/model`, or an empty string when the request recorded none. */
	model: string;
	requests: number;
	evaluated: number;
	reusedTokens: number;
	reusableTokens: number;
	retention: number | null;
	fullHits: number;
	partialHits: number;
	misses: number;
	lostTokens: number;
	lostCost: number | null;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** False when every request wrote zero tokens: the provider or gateway does not report writes. */
	cacheWriteReported: boolean | null;
}

export interface PrefixCacheReport {
	evaluated: number;
	fullHits: number;
	partialHits: number;
	misses: number;
	reusedTokens: number;
	reusableTokens: number;
	retention: number | null;
	lostTokens: number;
	/** Sum over the listed events that carry a price; null when none of them does. */
	lostCost: number | null;
	/** Sums over every request with usage on the branch, the first one included. */
	cacheReadTokens: number;
	cacheWriteTokens: number;
	cacheWriteReported: boolean | null;
	byModel: PrefixCacheModelRow[];
	events: PrefixCacheEvent[];
}

interface BandCounts {
	fullHits: number;
	partialHits: number;
	misses: number;
}

interface MutableRow extends BandCounts {
	model: string;
	requests: number;
	evaluated: number;
	reusedTokens: number;
	reusableTokens: number;
	lostTokens: number;
	/** null until a sample with a price is seen. */
	lostCost: number | null;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

/** Causes in the order the report lists them. */
const CAUSE_ORDER: readonly PrefixCacheCause[] = [
	"model",
	"system",
	"tools",
	"compaction",
	"contextEdit",
	"branch",
	"idle",
];

const EVENT_CAUSE: Partial<Record<string, PrefixCacheCause>> = {
	model: "model",
	compaction: "compaction",
	contextEdit: "contextEdit",
	branchSummary: "branch",
};

function addCost(total: number | null, cost: number | null): number | null {
	if (cost === null) return total;
	return (total ?? 0) + cost;
}

const BAND_COUNT: Record<PrefixCacheBand, keyof BandCounts> = {
	full: "fullHits",
	partial: "partialHits",
	miss: "misses",
};

function countBand(counts: BandCounts, retention: number): void {
	counts[BAND_COUNT[bandOf(retention)]] += 1;
}

/** Whether the prompt head changed between two requests: the system text, or the tool list. */
function headChanges(
	previous: ReplayedSystem | null,
	current: ReplayedSystem | null,
): { system: boolean; tools: boolean } {
	if (previous === current) return { system: false, tools: false };
	if (previous === null || current === null) return { system: true, tools: true };
	const sections = new Set([...Object.keys(previous.sections), ...Object.keys(current.sections)]);
	const system =
		previous.base !== current.base || [...sections].some((name) => previous.sections[name] !== current.sections[name]);
	return { system, tools: JSON.stringify(previous.tools) !== JSON.stringify(current.tools) };
}

function causesOf(
	step: Step,
	reference: Step,
	events: readonly InsightEvent[],
	idleMs: number | null,
): PrefixCacheCause[] {
	const found = new Set<PrefixCacheCause>();
	if (step.model !== reference.model) found.add("model");
	for (const event of events) {
		if (event.timestamp <= reference.timestamp || event.timestamp > step.timestamp) continue;
		const cause = EVENT_CAUSE[event.kind];
		if (cause !== undefined) found.add(cause);
	}
	const head = headChanges(reference.system, step.system);
	if (head.system) found.add("system");
	if (head.tools) found.add("tools");
	if (idleMs !== null && idleMs >= CACHE_IDLE_HINT_MS) found.add("idle");
	return CAUSE_ORDER.filter((cause) => found.has(cause));
}

/**
 * Score every request on the branch against the request before it and write the result onto
 * the step. The previous request is the reference because the next prompt extends it; a
 * request on an abandoned branch is not a bound on what could be reused.
 */
export function computePrefixCache(args: {
	entries: readonly SessionEntry[];
	steps: Step[];
	events: readonly InsightEvent[];
}): PrefixCacheReport {
	const { entries, steps, events } = args;
	const requests = assistantRequests(entries);
	const totals: BandCounts & {
		evaluated: number;
		reusedTokens: number;
		reusableTokens: number;
		lostTokens: number;
		lostCost: number | null;
	} = {
		evaluated: 0,
		fullHits: 0,
		partialHits: 0,
		misses: 0,
		reusedTokens: 0,
		reusableTokens: 0,
		lostTokens: 0,
		lostCost: null,
	};
	const rows = new Map<string, MutableRow>();
	const cacheEvents: PrefixCacheEvent[] = [];
	let cursor = -1;

	for (const [index, step] of steps.entries()) {
		const actual = step.actual;
		if (actual === undefined) continue;
		const key = step.model ?? "";
		let row = rows.get(key);
		if (row === undefined) {
			row = {
				model: key,
				requests: 0,
				evaluated: 0,
				reusedTokens: 0,
				reusableTokens: 0,
				fullHits: 0,
				partialHits: 0,
				misses: 0,
				lostTokens: 0,
				lostCost: null,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			};
			rows.set(key, row);
		}
		row.requests += 1;
		row.cacheReadTokens += actual.cacheRead;
		row.cacheWriteTokens += actual.cacheWrite;

		const reference = index > 0 ? steps[index - 1] : undefined;
		if (reference?.actual === undefined) continue;
		const reusable = Math.min(reference.actual.prompt, actual.prompt);
		if (!(reusable > 0)) continue;
		const reused = Math.min(actual.cacheRead, reusable);
		const retention = reused / reusable;
		const lost = reusable - reused;
		const unit = actual.nonCachedCost > 0 ? ratio(actual.nonCachedCost, actual.prompt - actual.cacheRead) : null;
		const lostCost = unit === null ? null : lost * unit;
		while (cursor + 1 < requests.length && (requests[cursor + 1]?.start ?? 0) < step.timestamp) cursor += 1;
		const earlier = cursor >= 0 ? requests[cursor] : undefined;
		const idleMs = earlier && earlier.end !== null ? Math.max(0, step.timestamp - earlier.end) : null;
		const sample: PrefixCacheSample = {
			reusable,
			reused,
			retention,
			lost,
			lostCost,
			idleMs,
			causes: causesOf(step, reference, events, idleMs),
		};
		step.prefixCache = sample;

		for (const target of [totals, row]) {
			target.evaluated += 1;
			target.reusedTokens += reused;
			target.reusableTokens += reusable;
			target.lostTokens += lost;
			countBand(target, retention);
		}
		// Only listed events carry a cost: a priced full hit must not turn an unknown loss into zero.
		if (isCacheEvent(sample)) {
			cacheEvents.push({ stepIndex: index, referenceIndex: index - 1, sample });
			totals.lostCost = addCost(totals.lostCost, lostCost);
			row.lostCost = addCost(row.lostCost, lostCost);
		}
	}

	const byModel = [...rows.values()].map((row) => ({
		model: row.model,
		requests: row.requests,
		evaluated: row.evaluated,
		reusedTokens: row.reusedTokens,
		reusableTokens: row.reusableTokens,
		retention: ratio(row.reusedTokens, row.reusableTokens),
		fullHits: row.fullHits,
		partialHits: row.partialHits,
		misses: row.misses,
		lostTokens: row.lostTokens,
		lostCost: row.lostCost,
		cacheReadTokens: row.cacheReadTokens,
		cacheWriteTokens: row.cacheWriteTokens,
		cacheWriteReported: row.requests > 0 ? row.cacheWriteTokens > 0 : null,
	}));
	const requestsWithUsage = byModel.reduce((sum, row) => sum + row.requests, 0);

	return {
		evaluated: totals.evaluated,
		fullHits: totals.fullHits,
		partialHits: totals.partialHits,
		misses: totals.misses,
		reusedTokens: totals.reusedTokens,
		reusableTokens: totals.reusableTokens,
		retention: ratio(totals.reusedTokens, totals.reusableTokens),
		lostTokens: totals.lostTokens,
		lostCost: totals.lostCost,
		cacheReadTokens: byModel.reduce((sum, row) => sum + row.cacheReadTokens, 0),
		cacheWriteTokens: byModel.reduce((sum, row) => sum + row.cacheWriteTokens, 0),
		cacheWriteReported: requestsWithUsage > 0 ? byModel.some((row) => row.cacheWriteTokens > 0) : null,
		byModel,
		events: cacheEvents,
	};
}
