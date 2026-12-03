import { describe, expect, it } from "vitest";
import { CATEGORY_ORDER } from "../src/model";
import { renderCurrentContext } from "../src/render/context";
import { renderTimingCard } from "../src/render/timing";
import { renderTokens } from "../src/render/tokens";
import { buildReport } from "../src/report";
import { fakeContext } from "./helpers/ctx";
import { assistantEntry, resetEntryIds, systemEntry, usage, userEntry } from "./helpers/entries";

function report(over: { reserve?: number; enabled?: boolean; prompt?: number; longUser?: boolean; cache?: number } = {}) {
	resetEntryIds();
	const entries = [
		systemEntry({ sections: { preamble: "base", skills: "catalog" }, timestamp: 1 }),
		userEntry(over.longUser === true ? "long user message ".repeat(40) : "hello there", 2),
		assistantEntry({ content: [{ type: "text", text: "answer" }], usage: usage(over.prompt ?? 1000, 20, over.cache ?? 5000, 100, 0.2), durationMs: 500, timestamp: 3 }),
	];
	return buildReport(
		fakeContext(
			{ entries },
			{
				getSettings: () => ({ compaction: { enabled: over.enabled ?? true, reserveTokens: over.reserve ?? 16_384 } }),
				getContextUsage: () => ({ tokens: 12_345, contextWindow: 200_000, percent: 6.2 }),
			},
		),
		{ mode: "full", lang: "en" },
	);
}

function throughputReport(lang: "en" | "zh" = "en") {
	resetEntryIds();
	const entries = [
		userEntry("hello", 0),
		assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
		assistantEntry({ content: [], usage: usage(0, 50, 0, 0, 0), durationMs: 2000, timestamp: 2000 }),
	];
	return buildReport(fakeContext({ entries }), { mode: "full", lang });
}

function metricValue(html: string, key: string): string | undefined {
	return html.match(new RegExp(`data-timing-metric="${key}"[\\s\\S]*?<div class="kpi-value">([^<]+)`))?.[1];
}

function requestRow(html: string, index: number): string {
	return html.match(new RegExp(`<tr data-request-step="${index}"[\\s\\S]*?</tr>`))?.[0] ?? "";
}

describe("renderTokens", () => {
	it("lists categories in the canonical order", () => {
		const html = renderTokens(report());
		const order = [...html.matchAll(/data-cat="([^"]+)"/g)].map((match) => match[1]);
		const expected = CATEGORY_ORDER.filter((id) => id !== "unattributed");
		expect(order.slice(0, expected.length)).toEqual(expected);
	});
	it("shows each category as a legend row with a bar, not a table row", () => {
		const html = renderTokens(report());
		expect(html).toContain('class="legend-row"');
		expect(html).not.toContain("<thead>");
		expect((html.match(/class="bar"/g) ?? []).length).toBeGreaterThan(5);
	});
	it("shows the residual row without a share or a bar", () => {
		const html = renderTokens(report());
		const row = html.slice(html.indexOf('data-cat="unattributed"'));
		const cell = row.slice(0, row.indexOf("</div>"));
		expect(cell).not.toContain('class="bar"');
		expect(cell).not.toMatch(/\d+(\.\d+)?%/);
	});
	it("keeps the unknown-system rows without a bar", () => {
		resetEntryIds();
		const entries = [
			userEntry("hi", 1),
			assistantEntry({ content: [{ type: "text", text: "x" }], usage: usage(50, 5, 0, 0, 0.1), timestamp: 2 }),
		];
		const html = renderTokens(buildReport(fakeContext({ entries }), { mode: "full", lang: "en" }));
		expect(html).toContain('data-unknown="system"');
		expect(html).not.toMatch(/data-unknown="system"[^>]*><[^>]*class="bar"/);
	});
	it("marks estimates and the billed total", () => {
		const html = renderTokens(report());
		expect(html).toContain("≈");
		expect(html).toContain('data-billed="1"');
		expect(html).toContain("81.97%");
	});
	it("omits the unattributed row when the estimate covers the prompt", () => {
		const r = report({ prompt: 10, longUser: true, cache: 0 });
		expect(r.steps[0]?.sums.unattributed).toBe(0);
		expect(renderTokens(r)).not.toContain('data-cat="unattributed"');
	});
});

describe("renderTimingCard", () => {
	it("has model, tool and overhead segments only", () => {
		const html = renderTimingCard(report());
		const segments = [...html.matchAll(/data-timing-seg="([^"]+)"/g)].map((match) => match[1]);
		expect(segments).toEqual(["model", "tools", "other"]);
	});
	it("shows a tps badge", () => {
		expect(renderTimingCard(report())).toContain('data-tps="1"');
	});
	it("uses legend rows rather than a table for the timing segments", () => {
		const html = renderTimingCard(report());
		expect(html.split("data-request-throughput")[0]).not.toContain("<thead>");
		expect(html).toContain('class="legend-row"');
	});
	it("keeps the per-step strip full width", () => {
		expect(renderTimingCard(report())).toContain('class="strip"');
	});
	it("shows overall throughput, model latency and empty request statistics for tiny outputs", () => {
		const html = renderTimingCard(throughputReport());
		expect(html).toContain('data-tps="1"');
		expect(metricValue(html, "activeTps")).toBe("38 tok/s");
		// Outputs of 100 and 50 tokens never reach the 256-token sample floor.
		expect(metricValue(html, "latestTps")).toBe("—");
		expect(metricValue(html, "medianTps")).toBe("—");
		expect(metricValue(html, "fastestTps")).toBe("—");
		expect(metricValue(html, "slowestTps")).toBe("—");
		expect(metricValue(html, "averageModelMs")).toBe("1.5s");
		expect(metricValue(html, "p95ModelMs")).toBe("2.0s");
		for (const label of [
			"Active-time TPS",
			"Latest request TPS",
			"Median request TPS",
			"Fastest request TPS",
			"Slowest request TPS",
			"Avg model latency",
			"P95 model latency",
		]) {
			expect(html).toContain(label);
		}
	});
	it("shows the request throughput distribution for requests with substantial output", () => {
		resetEntryIds();
		const entries = [
			userEntry("hello", 0),
			assistantEntry({ content: [], usage: usage(0, 500, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(0, 800, 0, 0, 0), durationMs: 2000, timestamp: 2000 }),
		];
		const html = renderTimingCard(buildReport(fakeContext({ entries }), { mode: "full", lang: "en" }));
		expect(metricValue(html, "activeTps")).toBe("325 tok/s");
		expect(metricValue(html, "latestTps")).toBe("400 tok/s");
		expect(metricValue(html, "medianTps")).toBe("450 tok/s");
		expect(metricValue(html, "fastestTps")).toBe("500 tok/s");
		expect(metricValue(html, "slowestTps")).toBe("400 tok/s");
	});
	it("renders per-request prompt, cache, output, model time, and tps", () => {
		const html = renderTimingCard(throughputReport());
		const table = html.slice(html.indexOf("data-request-throughput"));
		for (const header of ["Step", "Prompt", "Cache retention", "Missed", "Output", "Model time", "TPS"]) {
			expect(table).toContain(header);
		}
		expect(table).not.toContain(">Model<");
		const first = requestRow(html, 0);
		expect(first).toContain('data-locate-step="0"');
		expect(first).toContain('<td class="num">0</td>');
		expect(first.match(/—/g)).toHaveLength(2);
		expect(first).toContain("100 tok/s");
		expect(first).toContain("1.0s");
		expect(requestRow(html, 1)).toContain("25 tok/s");
		expect(requestRow(html, 1)).toContain("2.0s");
	});
	it("shows the model column only when the session used several models", () => {
		resetEntryIds();
		const entries = [
			userEntry("hello", 0),
			assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
			assistantEntry({ content: [], usage: usage(0, 50, 0, 0, 0), durationMs: 2000, timestamp: 2000, model: "m2" }),
		];
		const html = renderTimingCard(buildReport(fakeContext({ entries }), { mode: "full", lang: "en" }));
		expect(html.slice(html.indexOf("data-request-throughput"))).toContain(">Model<");
		expect(requestRow(html, 1)).toContain("p/m2");
	});
	it("shows the retention and missed tokens of a request", () => {
		resetEntryIds();
		const entries = [
			assistantEntry({ content: [], usage: usage(1000, 300, 0, 1000, 1), durationMs: 1000, timestamp: 10_000 }),
			assistantEntry({ content: [], usage: usage(400, 500, 2000, 0, 2), durationMs: 1000, timestamp: 20_000 }),
			assistantEntry({ content: [], usage: usage(1600, 700, 800, 0, 1.6), durationMs: 1000, timestamp: 30_000 }),
		];
		const html = renderTimingCard(buildReport(fakeContext({ entries }), { mode: "full", lang: "en" }));
		const row = requestRow(html, 2);
		expect(row).toContain("2.4k");
		expect(row).toContain("33.3%");
		expect(row).toContain("1.6k");
	});
	it("lists at most 4000 requests", () => {
		resetEntryIds();
		const base = buildReport(
			fakeContext({
				entries: [
					userEntry("hello", 0),
					assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
				],
			}),
			{ mode: "full", lang: "en" },
		);
		const step = base.steps[0];
		if (step === undefined) throw new Error("fixture produced no step");
		const steps = Array.from({ length: 4001 }, (_, index) => ({ ...step, index }));
		const html = renderTimingCard({ ...base, steps });
		expect(html.match(/data-request-step="/g)).toHaveLength(4000);
		expect(html).toContain("Per-request detail (4000)");
	});
	it("renders missing request values and marks estimated model time", () => {
		resetEntryIds();
		const missing = buildReport(
			fakeContext({
				entries: [userEntry("hello", 0), assistantEntry({ content: [], durationMs: 1000, timestamp: 1000 })],
			}),
			{ mode: "full", lang: "en" },
		);
		expect(requestRow(renderTimingCard(missing), 0).match(/—/g)).toHaveLength(5);

		resetEntryIds();
		const estimated = buildReport(
			fakeContext({
				entries: [
					userEntry("hello", 0),
					assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), timestamp: 1000 }),
				],
			}),
			{ mode: "full", lang: "en" },
		);
		expect(requestRow(renderTimingCard(estimated), 0)).toContain("≈1.0s");

		resetEntryIds();
		const zero = buildReport(
			fakeContext({
				entries: [
					userEntry("hello", 0),
					assistantEntry({ content: [], usage: usage(0, 100, 0, 0, 0), durationMs: 0, timestamp: 0 }),
				],
			}),
			{ mode: "full", lang: "en" },
		);
		expect(requestRow(renderTimingCard(zero), 0).match(/—/g)).toHaveLength(4);
	});
	it("localizes the new throughput metrics", () => {
		const html = renderTimingCard(throughputReport("zh"));
		expect(html).toContain("活跃时间 TPS");
		expect(html).toContain("请求 TPS 中位数");
		expect(html).toContain("逐请求明细");
	});
	it("does not render non-finite values for an invalid model duration", () => {
		resetEntryIds();
		const invalid = buildReport(
			fakeContext({
				entries: [
					userEntry("hello", 0),
					assistantEntry({
						content: [],
						usage: usage(0, 100, 0, 0, 0),
						durationMs: Number.NaN,
						timestamp: 1000,
					}),
				],
			}),
			{ mode: "full", lang: "en" },
		);
		const html = renderTimingCard(invalid);
		expect(html).not.toContain("NaN");
		expect(html).not.toContain("Infinity");
	});
});

describe("renderCurrentContext", () => {
	it("renders occupancy to one decimal", () => {
		expect(renderCurrentContext(report())).toContain("6.2%");
	});
	it("draws both reserve zones and the trigger line", () => {
		const html = renderCurrentContext(report());
		expect(html).toContain('data-reserve="headroom"');
		expect(html).toContain('data-reserve="output"');
		expect(html).toContain('data-trigger="1"');
	});
	it("lays the category legend out in a three column grid", () => {
		const html = renderCurrentContext(report());
		expect(html).toContain('class="legend legend-3"');
		expect(html).toContain('data-cat="user"');
	});
	it("renders the occupancy as one large number on the right", () => {
		expect(renderCurrentContext(report())).toContain('class="occupancy"');
	});
	it("explains when compaction is disabled", () => {
		const html = renderCurrentContext(report({ enabled: false }));
		expect(html).not.toContain('data-trigger="1"');
		expect(html).toContain("Automatic compaction is disabled");
	});
});
