import { describe, expect, it } from "vitest";
import { computeTiming, qualifiedTps } from "../src/session/timing";
import type { Step } from "../src/session/steps";
import { assistantEntry, resetEntryIds, tool, toolCall, toolResultEntry, usage, userEntry } from "./helpers/entries";

function step(index: number, timestamp: number, output = 0): Step {
	return {
		index,
		turn: 1,
		stepInTurn: index + 1,
		timestamp,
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
		...(output > 0 ? { actual: { prompt: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0, costFromProvider: true } } : {}),
	};
}

function distributionFixture() {
	const timestamps = [1000, 2000, 4000, 8000];
	const durations = [1000, 2000, 4000, 8000];
	const outputs = [100, 100, 400, 200];
	const entries = [
		userEntry("a", 0),
		...timestamps.map((timestamp, index) =>
			assistantEntry({
				content: [],
				usage: usage(0, outputs[index] ?? 0, 0, 0, 0),
				durationMs: durations[index],
				timestamp,
			}),
		),
	];
	const steps = timestamps.map((timestamp, index) => step(index, timestamp, outputs[index] ?? 0));
	return { entries, steps };
}

describe("computeTiming", () => {
	it("prefers durationMs and flags the estimate when it is missing", () => {
		resetEntryIds();
		const precise = computeTiming({
			entries: [userEntry("hi", 0), assistantEntry({ content: [], durationMs: 900, timestamp: 1000 })],
			steps: [step(0, 1000)],
			executions: [],
		});
		expect(precise.estimated.model).toBe(false);
		expect(precise.modelMs).toBe(900);
		const rough = computeTiming({
			entries: [userEntry("hi", 0), assistantEntry({ content: [], timestamp: 1000 })],
			steps: [step(0, 1000)],
			executions: [],
		});
		expect(rough.estimated.model).toBe(true);
		expect(rough.modelMs).toBe(1000);
	});
	it("excludes idle gaps of 120s or more", () => {
		resetEntryIds();
		const entries = [
			userEntry("a", 0),
			assistantEntry({ content: [{ type: "text", text: "x" }], durationMs: 1000, timestamp: 1000 }),
			userEntry("b", 602_000),
			assistantEntry({ content: [{ type: "text", text: "y" }], durationMs: 1000, timestamp: 603_000 }),
		];
		const steps = [step(0, 1000), step(1, 603_000)];
		const timing = computeTiming({ entries, steps, executions: [] });
		expect(timing.idleMs).toBeGreaterThanOrEqual(600_000);
		expect(timing.activeMs).toBeLessThan(timing.wallMs);
		expect(steps[0]?.idleMs).toBeGreaterThanOrEqual(600_000);
	});
	it("counts ask_user tool time as idle", () => {
		resetEntryIds();
		const entries = [
			userEntry("a", 0),
			assistantEntry({ content: [toolCall("c1", "ask_user")], durationMs: 1000, timestamp: 1000 }),
			toolResultEntry({ toolCallId: "c1", toolName: "ask_user", content: "answer", durationMs: 30_000, timestamp: 31_000 }),
			assistantEntry({ content: [{ type: "text", text: "done" }], durationMs: 500, timestamp: 32_000 }),
		];
		const steps = [step(0, 1000), step(1, 32_000)];
		const timing = computeTiming({
			entries,
			steps,
			executions: [{ name: "ask_user", nested: false, durationMs: 30_000, durationEstimated: false }],
		});
		expect(timing.idleMs).toBeGreaterThanOrEqual(30_000);
	});
	it("does not double count nested tool calls", () => {
		const timing = computeTiming({
			entries: [userEntry("a", 0), assistantEntry({ content: [], timestamp: 1 })],
			steps: [step(0, 1)],
			executions: [
				{ name: "code", nested: false, durationMs: 5000, durationEstimated: false },
				{ name: "bash", nested: true, durationMs: 2000, durationEstimated: false },
			],
		});
		expect(timing.toolMs).toBe(5000);
		expect(timing.toolCalls).toBe(2);
	});
	it("computes tps from model time", () => {
		const timing = computeTiming({
			entries: [userEntry("a", 0), assistantEntry({ content: [], durationMs: 2000, timestamp: 1000 })],
			steps: [step(0, 1000, 1000)],
			executions: [],
		});
		expect(timing.tps).toBeCloseTo(500, 5);
	});
	it("computes overall throughput, request distribution, and model latency", () => {
		const { entries, steps } = distributionFixture();
		const timing = computeTiming({ entries, steps, executions: [] });
		expect(timing.tps).toBeCloseTo(800 / 15, 5);
		expect(timing.activeTps).toBeCloseTo(50, 5);
		// Only the third request outputs 256 tokens or more, so it is the whole sample.
		expect(timing.latestTps).toBe(100);
		expect(timing.medianTps).toBe(100);
		expect(timing.fastestTps).toBe(100);
		expect(timing.slowestTps).toBe(100);
		expect(timing.averageModelMs).toBe(3750);
		expect(timing.p95ModelMs).toBe(8000);
	});
	it("leaves the request tps statistics empty when no request outputs 256 tokens", () => {
		resetEntryIds();
		const entries = [
			userEntry("a", 0),
			assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(0, 255, 0, 0, 0), durationMs: 1000, timestamp: 3000 }),
		];
		const timing = computeTiming({
			entries,
			steps: [step(0, 1000, 100), step(1, 3000, 255)],
			executions: [],
		});
		expect(timing.latestTps).toBeNull();
		expect(timing.medianTps).toBeNull();
		expect(timing.fastestTps).toBeNull();
		expect(timing.slowestTps).toBeNull();
		expect(timing.tps).toBeCloseTo(355 / 2, 5);
	});
	it("counts an output of exactly 256 tokens as a request tps sample", () => {
		const valid = { ...step(0, 1000, 256), durationMs: 1000 };
		expect(qualifiedTps(valid)).toBe(256);
		const timing = computeTiming({
			entries: [userEntry("a", 0), assistantEntry({ content: [], durationMs: 1000, timestamp: 1000 })],
			steps: [valid],
			executions: [],
		});
		expect(timing.medianTps).toBe(256);
		expect(qualifiedTps({ ...valid, actual: { ...valid.actual!, output: 255 } })).toBeNull();
	});
	it("keeps the latest valid tps when the last request has no usage", () => {
		const { entries, steps } = distributionFixture();
		entries.push(assistantEntry({ content: [], durationMs: 1000, timestamp: 16_000 }));
		steps.push(step(4, 16_000));
		const timing = computeTiming({ entries, steps, executions: [] });
		expect(timing.latestTps).toBe(100);
	});
	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
		"excludes an invalid numeric duration (%s) instead of estimating it",
		(durationMs) => {
			const { entries, steps } = distributionFixture();
			entries.push(assistantEntry({ content: [], usage: usage(0, 1000, 0, 0, 0), durationMs, timestamp: 17_000 }));
			const invalidStep = step(4, 17_000, 1000);
			invalidStep.durationMs = durationMs;
			steps.push(invalidStep);
			const timing = computeTiming({ entries, steps, executions: [] });
			expect(timing.latestTps).toBe(100);
			expect(timing.averageModelMs).toBe(3750);
			expect(invalidStep.durationMs).toBeUndefined();
			expect(invalidStep.durationEstimated).toBe(false);
		},
	);
	it("returns null throughput and latency statistics without samples", () => {
		const timing = computeTiming({ entries: [], steps: [], executions: [] });
		expect(timing).toMatchObject({
			activeTps: null,
			latestTps: null,
			medianTps: null,
			fastestTps: null,
			slowestTps: null,
			averageModelMs: null,
			p95ModelMs: null,
		});
	});
	it("rejects invalid per-request throughput samples", async () => {
		const { stepOutputTps } = await import("../src/session/timing");
		expect(stepOutputTps).toBeTypeOf("function");
		const valid = { ...step(0, 0, 100), durationMs: 1000 };
		expect(stepOutputTps(valid)).toBe(100);
		expect(stepOutputTps({ ...step(0, 0), durationMs: 1000 })).toBeNull();
		for (const output of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const candidate = { ...step(0, 0, 100), durationMs: 1000 };
			if (candidate.actual) candidate.actual.output = output;
			expect(stepOutputTps(candidate)).toBeNull();
		}
		for (const durationMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(stepOutputTps({ ...step(0, 0, 100), durationMs })).toBeNull();
		}
	});
});
