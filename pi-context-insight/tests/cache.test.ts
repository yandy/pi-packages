import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { bandOf, computePrefixCache, isCacheEvent } from "../src/session/cache";
import { collectEvents } from "../src/session/events";
import { buildSteps, type Step } from "../src/session/steps";
import {
	assistantEntry,
	branchSummaryEntry,
	compactionEntry,
	contextEditEntry,
	modelChangeEntry,
	resetEntryIds,
	systemEntry,
	tool,
	usage,
	userEntry,
} from "./helpers/entries";

function run(branch: SessionEntry[]): { steps: Step[]; report: ReturnType<typeof computePrefixCache> } {
	const { steps } = buildSteps({ branch, mode: "full" });
	const events = collectEvents({ entries: branch, steps, subagentRecords: [] });
	return { steps, report: computePrefixCache({ entries: branch, steps, events }) };
}

/** Three requests whose prompts are 2000, 2400 and 2400 tokens. */
function steady() {
	resetEntryIds();
	return [
		systemEntry({ sections: { preamble: "base" }, toolsAdded: [tool("read")], timestamp: 1 }),
		userEntry("q", 2),
		assistantEntry({ content: [{ type: "text", text: "a" }], usage: usage(1000, 300, 0, 1000, 1), durationMs: 1000, timestamp: 10_000 }),
		assistantEntry({ content: [{ type: "text", text: "b" }], usage: usage(400, 500, 2000, 0, 2), durationMs: 1000, timestamp: 20_000 }),
		assistantEntry({ content: [{ type: "text", text: "c" }], usage: usage(1600, 700, 800, 0, 1.6), durationMs: 1000, timestamp: 30_000 }),
	];
}

/** A system entry (e1), a user entry (e2) and two requests of 4000 and 5000 prompt tokens. */
function causeBase(middle: SessionEntry[] = [], second: Partial<Parameters<typeof assistantEntry>[0]> = {}) {
	resetEntryIds();
	return [
		systemEntry({ sections: { preamble: "base" }, toolsAdded: [tool("read")], timestamp: 1 }),
		userEntry("q", 2),
		assistantEntry({ content: [], usage: usage(4000, 10, 0, 0, 0), timestamp: 1000 }),
		...middle,
		assistantEntry({ content: [], usage: usage(5000, 10, 0, 0, 0), timestamp: 5000, ...second }),
	];
}

describe("computePrefixCache", () => {
	it("scores each request against the previous one on the branch", () => {
		const { steps, report } = run(steady());
		expect(steps[0]?.prefixCache).toBeUndefined();
		expect(steps[1]?.prefixCache).toEqual({
			reusable: 2000,
			reused: 2000,
			retention: 1,
			lost: 0,
			lostCost: 0,
			idleMs: 9000,
			causes: [],
		});
		expect(steps[2]?.prefixCache).toMatchObject({ reusable: 2400, reused: 800, lost: 1600, idleMs: 9000, causes: [] });
		expect(steps[2]?.prefixCache?.retention).toBeCloseTo(1 / 3, 10);
		expect(steps[2]?.prefixCache?.lostCost).toBeCloseTo(0.8, 10);
		expect(report).toMatchObject({
			evaluated: 2,
			fullHits: 1,
			partialHits: 1,
			misses: 0,
			reusedTokens: 2800,
			reusableTokens: 4400,
			lostTokens: 1600,
			cacheReadTokens: 2800,
			cacheWriteTokens: 1000,
			cacheWriteReported: true,
		});
		expect(report.retention).toBeCloseTo(2800 / 4400, 10);
		expect(report.lostCost).toBeCloseTo(0.8, 10);
		expect(report.events).toHaveLength(1);
		expect(report.events[0]).toMatchObject({ stepIndex: 2, referenceIndex: 1 });
		expect(report.byModel).toHaveLength(1);
		expect(report.byModel[0]).toMatchObject({
			model: "p/m",
			requests: 3,
			evaluated: 2,
			fullHits: 1,
			partialHits: 1,
			misses: 0,
			lostTokens: 1600,
			cacheWriteTokens: 1000,
			cacheWriteReported: true,
		});
	});

	it("clamps a cache read larger than the previous prompt to a full hit", () => {
		resetEntryIds();
		const { steps, report } = run([
			assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(100, 10, 1200, 0, 0), timestamp: 2000 }),
		]);
		expect(steps[1]?.prefixCache).toMatchObject({ reusable: 1000, reused: 1000, retention: 1, lost: 0 });
		expect(report.events).toEqual([]);
		expect(report.fullHits).toBe(1);
	});

	it("caps the reusable prefix at the shorter prompt after a compaction", () => {
		resetEntryIds();
		const { steps, report } = run([
			systemEntry({ sections: { preamble: "base" }, timestamp: 1 }),
			userEntry("q", 2),
			assistantEntry({ content: [], usage: usage(5000, 10, 0, 0, 0), timestamp: 1000 }),
			compactionEntry({ summary: "s", tokensBefore: 5000, firstKeptEntryId: "e2", timestamp: 1500 }),
			assistantEntry({ content: [], usage: usage(1500, 10, 1500, 0, 0), timestamp: 2000 }),
		]);
		expect(steps[1]?.prefixCache).toMatchObject({ reusable: 3000, reused: 1500, retention: 0.5, lost: 1500, causes: ["compaction"] });
		expect(report.events).toHaveLength(1);
		expect(report.events[0]?.stepIndex).toBe(1);
	});

	it("attributes a miss to idle time before the request", () => {
		resetEntryIds();
		const { steps, report } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 500_000 }),
		]);
		expect(steps[1]?.prefixCache).toMatchObject({ retention: 0, lost: 2000, idleMs: 498_000, causes: ["idle"] });
		expect(report.misses).toBe(1);
		expect(report.events).toHaveLength(1);
	});

	it("leaves idle unknown when the previous request has no duration", () => {
		resetEntryIds();
		const { steps } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 500_000 }),
		]);
		expect(steps[1]?.prefixCache).toMatchObject({ idleMs: null, causes: [] });
	});

	it("measures idle from the previous request's own start and duration", () => {
		resetEntryIds();
		// The host stamps the entry when the finished message is appended, not when the request started.
		const first = assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), durationMs: 600_000, timestamp: 1000 });
		first.timestamp = new Date(601_000).toISOString();
		const second = assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 961_000 });
		const { steps } = run([first, second]);
		expect(steps[1]?.prefixCache).toMatchObject({ idleMs: 360_000, causes: ["idle"] });
	});

	it("does not score a request whose predecessor has no usage", () => {
		resetEntryIds();
		const { steps, report } = run([
			assistantEntry({ content: [], durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 3000 }),
		]);
		expect(steps[1]?.prefixCache).toBeUndefined();
		expect(report).toMatchObject({ evaluated: 0, retention: null, lostTokens: 0 });
	});

	it("keeps the missed cost unknown when only zero-loss samples carry a price", () => {
		resetEntryIds();
		const { steps, report } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 1), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(400, 10, 2000, 0, 2), durationMs: 1000, timestamp: 3000 }),
			assistantEntry({
				content: [],
				usage: { input: 3000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 3010, cost: { total: 0 } },
				durationMs: 1000,
				timestamp: 5000,
			}),
		]);
		expect(steps[1]?.prefixCache?.lostCost).toBe(0);
		expect(steps[2]?.prefixCache?.lostCost).toBeNull();
		expect(report.lostTokens).toBe(2400);
		expect(report.lostCost).toBeNull();
	});

	it("treats a non-finite cost component as zero", () => {
		resetEntryIds();
		const { steps } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), timestamp: 1000 }),
			assistantEntry({
				content: [],
				usage: { input: 3000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 3010, cost: { input: Number.NaN, cacheWrite: Number.POSITIVE_INFINITY, total: 1 } },
				timestamp: 3000,
			}),
		]);
		expect(steps[1]?.actual?.nonCachedCost).toBe(0);
		expect(steps[1]?.prefixCache?.lostCost).toBeNull();
	});

	it("detects each session-side cause", () => {
		const cases: Array<[SessionEntry[], string[]]> = [
			[causeBase([], { model: "m2" }), ["model"]],
			[causeBase([modelChangeEntry("p", "m9", 2000)]), ["model"]],
			[causeBase([systemEntry({ sections: { rules: "r" }, timestamp: 2000 })]), ["system"]],
			[causeBase([systemEntry({ toolsAdded: [tool("write")], timestamp: 2000 })]), ["tools"]],
			[causeBase([contextEditEntry("e2", { content: [{ type: "text", text: "edited" }] }, 2000)]), ["contextEdit"]],
			[causeBase([branchSummaryEntry("summary", "e2", 2000)]), ["branch"]],
			[causeBase(), []],
		];
		for (const [entries, expected] of cases) {
			const { steps } = run(entries);
			expect(steps[1]?.prefixCache?.causes, JSON.stringify(expected)).toEqual(expected);
		}
	});

	it("lists every cause that applies, in the fixed order", () => {
		resetEntryIds();
		const { steps } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 500_000, model: "m2" }),
		]);
		expect(steps[1]?.prefixCache?.causes).toEqual(["model", "idle"]);
	});

	it("groups by model and keeps an empty key for a request without one", () => {
		const { report } = run(causeBase([], { model: "m2" }));
		expect(report.byModel.map((row) => row.model)).toEqual(["p/m", "p/m2"]);

		resetEntryIds();
		const bare = assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), timestamp: 2000 }) as {
			message: Record<string, unknown>;
		};
		delete bare.message.provider;
		delete bare.message.model;
		const { steps, report: unknownModel } = run([
			assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), timestamp: 1000 }),
			bare as SessionEntry,
		]);
		expect(steps[1]?.model).toBeUndefined();
		const row = unknownModel.byModel.find((candidate) => candidate.model === "");
		expect(row).toMatchObject({ model: "", requests: 1, cacheWriteReported: false });
	});

	it("returns a null cost when the request carries no cost breakdown", () => {
		resetEntryIds();
		const { steps, report } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), timestamp: 1000 }),
			assistantEntry({
				content: [],
				usage: { input: 3000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 3010, cost: { total: 1.6 } },
				timestamp: 5000,
			}),
		]);
		expect(steps[1]?.prefixCache?.lostCost).toBeNull();
		expect(report.lostCost).toBeNull();
	});

	it("reports cache writes as not reported when every write is zero", () => {
		resetEntryIds();
		const { report } = run([
			assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 5000 }),
		]);
		expect(report.cacheWriteReported).toBe(false);
		expect(report.cacheWriteTokens).toBe(0);
	});

	it("returns an empty report without requests", () => {
		expect(computePrefixCache({ entries: [], steps: [], events: [] })).toEqual({
			evaluated: 0,
			fullHits: 0,
			partialHits: 0,
			misses: 0,
			reusedTokens: 0,
			reusableTokens: 0,
			retention: null,
			lostTokens: 0,
			lostCost: null,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			cacheWriteReported: null,
			byModel: [],
			events: [],
		});
	});
});

describe("prefix cache bands and events", () => {
	it("bands a retention ratio", () => {
		expect(bandOf(0.95)).toBe("full");
		expect(bandOf(0.9499)).toBe("partial");
		expect(bandOf(0.05)).toBe("partial");
		expect(bandOf(0.049)).toBe("miss");
	});
	it("lists a request as an event only for a real loss", () => {
		const sample = { reusable: 100_000, reused: 5000, retention: 0.05, lost: 95_000, lostCost: null, idleMs: null, causes: [] };
		expect(isCacheEvent(sample)).toBe(true);
		expect(isCacheEvent({ ...sample, retention: 0.96, lost: 4000 })).toBe(false);
		expect(isCacheEvent({ ...sample, retention: 0.5, lost: 1023 })).toBe(false);
	});
});
