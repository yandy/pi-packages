import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { computePrefixCache } from "../src/session/cache";
import { collectEvents } from "../src/session/events";
import { bucketOf, computeSpeed, PROMPT_BUCKETS, speedStatsOf } from "../src/session/speed";
import { buildSteps, type Step } from "../src/session/steps";
import { buildReport } from "../src/report";
import { fakeContext } from "./helpers/ctx";
import { assistantEntry, resetEntryIds, usage, userEntry } from "./helpers/entries";

/** Four consecutive requests: 10k, 30k and 60k prompt tokens, then one without usage. */
function fixture() {
	resetEntryIds();
	return [
		userEntry("q", 1),
		assistantEntry({ content: [], usage: usage(10_000, 300, 0, 0, 0), durationMs: 3000, timestamp: 1000 }),
		assistantEntry({ content: [], usage: usage(2000, 600, 28_000, 0, 0), durationMs: 4000, timestamp: 5000 }),
		assistantEntry({ content: [], usage: usage(45_000, 100, 15_000, 0, 0), durationMs: 2000, timestamp: 9000, model: "m2" }),
		assistantEntry({ content: [], durationMs: 1000, timestamp: 12_000 }),
	];
}

function speedOf(entries: SessionEntry[]) {
	const { steps } = buildSteps({ branch: entries, mode: "full" });
	const events = collectEvents({ entries, steps, subagentRecords: [] });
	computePrefixCache({ entries, steps, events });
	return computeSpeed({ steps });
}

function step(over: Partial<Step>): Step {
	return {
		index: 0,
		turn: 1,
		stepInTurn: 1,
		timestamp: 1000,
		durationEstimated: false,
		activeMs: 0,
		idleMs: 0,
		sums: {} as never,
		estimatedTotal: 0,
		delta: {},
		deltaTotal: 0,
		itemRanges: [],
		eventIds: [],
		hasDetails: true,
		brief: { inputs: [], replies: [] },
		system: null,
		...over,
	};
}

const outputOf = (output: number) => ({ prompt: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0, nonCachedCost: 0 });

describe("computeSpeed", () => {
	it("splits the sample by model, prompt size and cache state", () => {
		const report = speedOf(fixture());
		expect(report.sample).toBe(3);
		expect(report.byModel).toHaveLength(2);
		expect(report.byModel[0]).toMatchObject({
			model: "p/m",
			requests: 2,
			output: 900,
			modelMs: 7000,
			medianTps: 125,
			medianModelMs: 3500,
			p95ModelMs: 4000,
		});
		expect(report.byModel[0]?.weightedTps).toBeCloseTo(900 / 7, 10);
		expect(report.byModel[1]).toEqual({
			model: "p/m2",
			requests: 1,
			output: 100,
			modelMs: 2000,
			weightedTps: 50,
			medianTps: null,
			medianModelMs: 2000,
			p95ModelMs: 2000,
		});
		expect(report.byPromptBucket.map((row) => row.bucket.label)).toEqual(["< 25k", "25k–50k", "50k–100k"]);
		expect(report.byPromptBucket[0]).toMatchObject({
			requests: 1,
			weightedTps: 100,
			medianTps: 100,
			medianModelMs: 3000,
			p95ModelMs: 3000,
		});
		expect(report.byPromptBucket[1]).toMatchObject({ requests: 1, weightedTps: 150, medianTps: 150 });
		expect(report.byPromptBucket[2]).toMatchObject({ requests: 1, weightedTps: 50, medianTps: null });
		expect(report.byCacheState.hit).toMatchObject({ requests: 1, weightedTps: 150, medianTps: 150 });
		expect(report.byCacheState.miss).toMatchObject({ requests: 1, weightedTps: 50, medianTps: null });
	});

	it("assigns prompt sizes to left-closed buckets", () => {
		expect(PROMPT_BUCKETS.map((bucket) => bucket.label)).toEqual(["< 25k", "25k–50k", "50k–100k", "100k–200k", "≥ 200k"]);
		expect(bucketOf(0).label).toBe("< 25k");
		expect(bucketOf(24_999).label).toBe("< 25k");
		expect(bucketOf(25_000).label).toBe("25k–50k");
		expect(bucketOf(49_999).label).toBe("25k–50k");
		expect(bucketOf(50_000).label).toBe("50k–100k");
		expect(bucketOf(100_000).label).toBe("100k–200k");
		expect(bucketOf(199_999).label).toBe("100k–200k");
		expect(bucketOf(200_000).label).toBe("≥ 200k");
		expect(bucketOf(10_000_000).label).toBe("≥ 200k");
	});

	it("keeps requests without usage or a positive duration out of the sample", () => {
		const report = computeSpeed({
			steps: [
				step({ index: 0, timestamp: 1000, durationMs: 0, actual: outputOf(100) }),
				step({ index: 1, timestamp: 2000, actual: outputOf(100) }),
				step({ index: 2, timestamp: 3000, durationMs: 1000, actual: outputOf(400) }),
			],
		});
		expect(report.sample).toBe(1);
		expect(report.byModel[0]?.medianTps).toBe(400);
		expect(report.byCacheState).toEqual({ hit: null, miss: null });
	});

	it("returns an empty report without samples", () => {
		expect(computeSpeed({ steps: [] })).toEqual({ sample: 0, byModel: [], byPromptBucket: [], byCacheState: { hit: null, miss: null } });
		expect(speedStatsOf([])).toBeNull();
	});
});

describe("buildReport", () => {
	it("attaches the prefix cache and speed reports", () => {
		const report = buildReport(fakeContext({ entries: fixture() }), { mode: "full", lang: "en" });
		expect(report.speed.sample).toBe(3);
		expect(report.cache).toMatchObject({ evaluated: 2, fullHits: 1, partialHits: 1, misses: 0 });
		expect(report.steps[1]?.prefixCache?.retention).toBe(1);
	});
	it("records the per-request table cap as a rows truncation", () => {
		resetEntryIds();
		const entries = Array.from({ length: 4001 }, (_, index) =>
			assistantEntry({ content: [], usage: usage(1, 1, 0, 0, 0), timestamp: index + 1 }),
		);
		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });
		expect(report.steps).toHaveLength(4001);
		expect(report.truncation).toContainEqual({ kind: "rows", limit: 4000, actual: 1 });
	}, 30_000);
	it("records the cache event cap as a rows truncation", () => {
		resetEntryIds();
		const entries = Array.from({ length: 52 }, (_, index) =>
			assistantEntry({ content: [], usage: usage(10_000, 10, 0, 0, 0), timestamp: index + 1 }),
		);
		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });
		expect(report.cache.events).toHaveLength(51);
		expect(report.truncation).toContainEqual({ kind: "rows", limit: 50, actual: 1 });
	});
});
