import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatTps } from "../src/format";
import { renderFamily } from "../src/render/family";
import { describe, expect, it } from "vitest";
import { renderCacheCard } from "../src/render/cache";
import { renderSpeedCard } from "../src/render/speed";
import { buildReport } from "../src/report";
import { fakeContext } from "./helpers/ctx";
import { assistantEntry, resetEntryIds, systemEntry, tool, usage, userEntry } from "./helpers/entries";

/** Three requests whose prompts are 2000, 2400 and 2400 tokens. */
function steady(second: Partial<Parameters<typeof assistantEntry>[0]> = {}) {
	resetEntryIds();
	return [
		systemEntry({ sections: { preamble: "base" }, toolsAdded: [tool("read")], timestamp: 1 }),
		userEntry("q", 2),
		assistantEntry({ content: [{ type: "text", text: "a" }], usage: usage(1000, 300, 0, 1000, 1), durationMs: 1000, timestamp: 10_000 }),
		assistantEntry({ content: [{ type: "text", text: "b" }], usage: usage(400, 500, 2000, 0, 2), durationMs: 1000, timestamp: 20_000, ...second }),
		assistantEntry({ content: [{ type: "text", text: "c" }], usage: usage(1600, 700, 800, 0, 1.6), durationMs: 1000, timestamp: 30_000 }),
	];
}

function reportOf(entries: SessionEntry[], lang: "en" | "zh" = "en") {
	return buildReport(fakeContext({ entries }), { mode: "full", lang });
}

function cacheMetric(html: string, key: string): string | undefined {
	return html.match(new RegExp(`data-cache-metric="${key}"[\\s\\S]*?<div class="kpi-value">([\\s\\S]*?)</div>`))?.[1];
}

function eventRow(html: string, index: number): string {
	return html.match(new RegExp(`<div class="cache-event-row" data-cache-event="${index}"[\\s\\S]*?</div>`))?.[0] ?? "";
}

describe("renderCacheCard", () => {
	it("renders the five cache metrics", () => {
		const html = renderCacheCard(reportOf(steady()));
		expect(html).toContain('class="card span-6" id="cache"');
		expect(cacheMetric(html, "retention")).toBe("63.6%");
		expect(cacheMetric(html, "bands")).toBe("1 / 1 / 0");
		expect(cacheMetric(html, "lost")).toBe("1.6k");
		expect(cacheMetric(html, "lostCost")).toBe("$0.80");
		expect(cacheMetric(html, "write")).toContain('data-i18n="cache.writeReported"');
		expect(html).toContain("read 2.8k · write 1.0k");
		expect(html).toContain("36.4% of reusable");
		expect(html).not.toContain("%%");
		expect(html).toContain("data-cache-bands");
		expect([...html.matchAll(/data-band="(\w+)"/g)].map((match) => match[1])).toEqual(["full", "partial", "miss"]);
	});

	it("lists miss events with their cause and a step link", () => {
		const html = renderCacheCard(reportOf(steady()));
		const row = eventRow(html, 2);
		expect(row).toContain('data-locate-step="2"');
		expect(row).toContain("T1 · S3");
		expect(row).toContain("2.4k → 800 (33.3%)");
		expect(row).toContain('data-cache-cause="none"');
		expect(row).toContain("missed 1.6k");
		expect(row).toContain("≈ $0.80");
		expect(html).toContain("Cache miss events (1)");
	});

	it("shows the idle cause with the gap length", () => {
		resetEntryIds();
		const html = renderCacheCard(
			reportOf([
				assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
				assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 500_000 }),
			]),
		);
		expect(eventRow(html, 1)).toContain('data-cache-cause="idle"');
		expect(eventRow(html, 1)).toContain("idle 8m18s before the request");
	});

	it("renders the per-model table only with two or more models", () => {
		expect(renderCacheCard(reportOf(steady()))).not.toContain("data-cache-by-model");
		const html = renderCacheCard(reportOf(steady({ model: "m2" })));
		const table = html.match(/<table data-cache-by-model[\s\S]*?<\/table>/)?.[0] ?? "";
		expect(table).toContain(">p/m<");
		expect(table).toContain(">p/m2<");
		expect(table).toContain("Requests");
		expect(table).toContain("Retention");
		expect(table).toContain("Writes");
	});

	it("labels a request without a model as unknown", () => {
		resetEntryIds();
		const bare = assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), timestamp: 2000 }) as {
			message: Record<string, unknown>;
		};
		delete bare.message.provider;
		delete bare.message.model;
		const html = renderCacheCard(reportOf([assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), timestamp: 1000 }), bare as SessionEntry]));
		expect(html.match(/<table data-cache-by-model[\s\S]*?<\/table>/)?.[0]).toContain("unknown model");
	});

	it("flags unreported cache writes", () => {
		resetEntryIds();
		const html = renderCacheCard(
			reportOf([
				assistantEntry({ content: [], usage: usage(2000, 10, 0, 0, 0), timestamp: 1000 }),
				assistantEntry({ content: [], usage: usage(3000, 10, 0, 0, 0), timestamp: 5000 }),
			]),
		);
		expect(html).toContain('data-i18n="cache.writeNotReported"');
	});

	it("caps the event list at 50 rows", () => {
		const base = reportOf(steady());
		const sample = base.steps[2]?.prefixCache;
		expect(sample).toBeDefined();
		const events = Array.from({ length: 51 }, (_, index) => ({ stepIndex: index, referenceIndex: index - 1, sample }));
		const html = renderCacheCard({ ...base, cache: { ...base.cache, events } });
		expect((html.match(/data-cache-event="/g) ?? []).length).toBe(50);
		expect(html).toContain('data-i18n="common.omitted"');
		expect(html).toContain(`data-i18n-params='{"count":1}'`);
	});

	it("renders placeholders for a single request", () => {
		resetEntryIds();
		const html = renderCacheCard(reportOf([assistantEntry({ content: [], usage: usage(1000, 10, 0, 0, 0), durationMs: 500, timestamp: 1000 })]));
		expect(cacheMetric(html, "retention")).toBe("—");
		expect(cacheMetric(html, "bands")).toBe("0 / 0 / 0");
		expect(html).toContain("— of reusable");
		expect(html).not.toContain("data-cache-bands");
		expect(html).not.toContain("data-cache-events");
		expect(html).not.toContain("NaN");
	});

	it("renders an empty state without usage", () => {
		resetEntryIds();
		const html = renderCacheCard(reportOf([assistantEntry({ content: [], durationMs: 500, timestamp: 1000 })]));
		expect(html).toContain('data-empty="cache"');
		expect(html).not.toContain("data-cache-metric");
	});

	it("localizes the card", () => {
		const several = renderCacheCard(reportOf(steady({ model: "m2" }), "zh"));
		for (const text of ["前缀保持率", "按模型", "未命中事件", "换模型 → p/m"]) expect(several).toContain(text);
		const single = renderCacheCard(reportOf(steady(), "zh"));
		expect(single).toContain("会话侧未发现原因");
	});
});

/** Four consecutive requests: 10k, 30k and 60k prompt tokens, then one without usage. */
function speedFixture() {
	resetEntryIds();
	return [
		userEntry("q", 1),
		assistantEntry({ content: [], usage: usage(10_000, 300, 0, 0, 0), durationMs: 3000, timestamp: 1000 }),
		assistantEntry({ content: [], usage: usage(2000, 600, 28_000, 0, 0), durationMs: 4000, timestamp: 5000 }),
		assistantEntry({ content: [], usage: usage(45_000, 100, 15_000, 0, 0), durationMs: 2000, timestamp: 9000, model: "m2" }),
		assistantEntry({ content: [], durationMs: 1000, timestamp: 12_000 }),
	];
}

function tableBody(html: string, by: string): string {
	return html.match(new RegExp(`<table data-speed-by="${by}"[\\s\\S]*?<tbody>([\\s\\S]*?)</tbody>`))?.[1] ?? "";
}

describe("renderSpeedCard", () => {
	it("renders the three breakdowns", () => {
		const html = renderSpeedCard(reportOf(speedFixture()));
		expect(html).toContain('class="card span-6" id="speed"');
		expect(html).toContain("3 requests");
		const byModel = tableBody(html, "model");
		expect(byModel).toContain("p/m2");
		expect(byModel).toContain("129 tok/s");
		expect(byModel).toContain("125 tok/s");
		const byPrompt = tableBody(html, "prompt");
		for (const label of ["&lt; 25k", "25k–50k", "50k–100k"]) expect(byPrompt).toContain(label);
		expect(byPrompt).not.toContain("100k–200k");
		const byCache = tableBody(html, "cache");
		expect(byCache).toContain("Hit (≥ 95%)");
		expect(byCache).toContain("Miss (&lt; 95%)");
		expect(byCache).toContain("150 tok/s");
		expect(byCache).toContain("50 tok/s");
		expect(byCache).toContain("—");
	});

	it("hides the per-model table for a single-model session", () => {
		const entries = speedFixture();
		entries[3] = assistantEntry({ content: [], usage: usage(45_000, 100, 15_000, 0, 0), durationMs: 2000, timestamp: 9000 });
		const html = renderSpeedCard(reportOf(entries));
		expect(html).not.toContain('data-speed-by="model"');
		expect(html).toContain('data-speed-by="prompt"');
		expect(html).toContain('data-speed-by="cache"');
	});

	it("renders an empty state without usage", () => {
		resetEntryIds();
		const html = renderSpeedCard(reportOf([assistantEntry({ content: [], durationMs: 500, timestamp: 1000 })]));
		expect(html).toContain('data-empty="speed"');
		expect(html).not.toContain("<table");
	});
	it("says so when every request with usage lacks a positive duration", () => {
		resetEntryIds();
		const html = renderSpeedCard(
			reportOf([
				assistantEntry({ content: [], usage: usage(1000, 100, 0, 0, 0), durationMs: 0, timestamp: 1000 }),
				assistantEntry({ content: [], usage: usage(1000, 100, 0, 0, 0), durationMs: -1, timestamp: 3000 }),
			]),
		);
		expect(html).toContain('data-empty="speed"');
		expect(html).toContain("No request has usage with a positive model duration.");
	});
	it("labels a request without a model as unknown", () => {
		resetEntryIds();
		const bare = assistantEntry({ content: [], usage: usage(5000, 300, 0, 0, 0), durationMs: 1000, timestamp: 3000 }) as {
			message: Record<string, unknown>;
		};
		delete bare.message.provider;
		delete bare.message.model;
		const html = renderSpeedCard(
			reportOf([
				assistantEntry({ content: [], usage: usage(10_000, 300, 0, 0, 0), durationMs: 1000, timestamp: 1000 }),
				bare as SessionEntry,
			]),
		);
		expect(tableBody(html, "model")).toContain("unknown model");
	});
	it("labels the group column of the hit-versus-miss table", () => {
		const html = renderSpeedCard(reportOf(speedFixture(), "zh"));
		expect(html.slice(html.indexOf('data-speed-by="cache"'))).toContain("分组");
	});

	it("localizes the card", () => {
		const html = renderSpeedCard(reportOf(speedFixture(), "zh"));
		for (const text of ["速度分解", "按上下文大小", "命中 vs 未命中", "请求数", "加权 TPS"]) expect(html).toContain(text);
	});
});

describe("compact child reports", () => {
	it("adds tps and retention to the child table", () => {
		const child = reportOf(steady());
		resetEntryIds();
		const parent = reportOf([userEntry("q", 1)]);
		const member = { id: "a1", parentId: "s1", depth: 1, status: "completed" as const, steps: 3 };
		const html = renderFamily({
			...parent,
			family: { members: [member], children: [{ member, report: { ...child, generatedAt: "", family: { members: [], children: [] } } }] },
		});
		expect(html.match(/data-child-metric="tps">([^<]+)</)?.[1]).toBe(formatTps(child.timing.tps));
		expect(html).toContain("500 tok/s");
		expect(html).toContain('data-child-metric="retention">63.6%');
		expect(html).toContain('data-i18n="family.retention"');
	});
});
