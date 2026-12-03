import { fmtClock, fmtCost, fmtDuration, fmtShare, fmtTokens, formatPercent } from "../format";
import { t } from "../i18n";
import type { Lang } from "../model";
import type { InsightReport } from "../report";
import { CACHE_EVENT_ROW_LIMIT, type PrefixCacheEvent, type PrefixCacheModelRow } from "../session/cache";
import type { PrefixCacheCause } from "../session/steps";
import { esc } from "./escape";
import { chip, i18nAttrs, section } from "./layout";

interface BandCounts {
	fullHits: number;
	partialHits: number;
	misses: number;
}

const BAND_SEGMENTS: ReadonlyArray<[id: string, count: (counts: BandCounts) => number, color: string]> = [
	["full", (counts) => counts.fullHits, "var(--ok)"],
	["partial", (counts) => counts.partialHits, "var(--warn)"],
	["miss", (counts) => counts.misses, "var(--err)"],
];

function bandsText(counts: BandCounts): string {
	return `${counts.fullHits} / ${counts.partialHits} / ${counts.misses}`;
}

/** A share bar of the three bands; nothing to draw before any request has a reference. */
function bandStack(counts: BandCounts): string {
	const total = counts.fullHits + counts.partialHits + counts.misses;
	if (total <= 0) return "";
	return `<div class="stack" data-cache-bands aria-hidden="true">${BAND_SEGMENTS.map(
		([id, count, color]) =>
			`<i data-band="${id}" style="width:${((count(counts) / total) * 100).toFixed(2)}%;background:${color}"></i>`,
	).join("")}</div>`;
}

function note(lang: Lang, key: string, params?: Record<string, string | number>): string {
	return `<span ${i18nAttrs(key, params)}>${esc(t(lang, { key, params }))}</span>`;
}

function tile(lang: Lang, id: string, labelKey: string, value: string, sub: string): string {
	return `<div class="kpi" data-cache-metric="${id}"><div class="kpi-label" ${i18nAttrs(labelKey)}>${esc(t(lang, { key: labelKey }))}</div><div class="kpi-value">${value}</div>${sub === "" ? "" : `<div class="kpi-sub">${sub}</div>`}</div>`;
}

function writesCell(lang: Lang, row: PrefixCacheModelRow): string {
	if (row.cacheWriteReported === false) {
		return chip({ text: t(lang, { key: "cache.writeNotReported" }), tone: "warn", i18n: "cache.writeNotReported" });
	}
	return esc(fmtTokens(row.cacheWriteTokens));
}

function modelTable(report: InsightReport): string {
	const lang = report.lang;
	const rows = report.cache.byModel;
	if (rows.length < 2) return "";
	const body = rows
		.map((row) => {
			const label = row.model === "" ? note(lang, "cache.unknownModel") : esc(row.model);
			return `<tr data-cache-model="${esc(row.model)}"><td>${label}</td><td class="num">${row.requests}</td><td class="num">${esc(formatPercent(row.retention))}</td><td class="num">${esc(bandsText(row))}</td><td class="num">${esc(fmtTokens(row.lostTokens))}</td><td class="num">${writesCell(lang, row)}</td></tr>`;
		})
		.join("");
	const head = [
		["table.model", ""],
		["table.requests", "num"],
		["table.retention", "num"],
		["cache.bands", "num"],
		["table.missed", "num"],
		["cache.writes", "num"],
	]
		.map(([key, align]) => `<th class="${align}" ${i18nAttrs(key)}>${esc(t(lang, { key }))}</th>`)
		.join("");
	return `<h3 ${i18nAttrs("cache.byModel")}>${esc(t(lang, { key: "cache.byModel" }))}</h3>
<table data-cache-by-model><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function causeChip(lang: Lang, cause: PrefixCacheCause, event: PrefixCacheEvent, report: InsightReport): string {
	const key = `cache.cause.${cause}`;
	const step = report.steps[event.stepIndex];
	let params: Record<string, string | number> | undefined;
	if (cause === "model") params = { to: step?.model ?? "—" };
	if (cause === "idle" && event.sample.idleMs !== null) params = { gap: fmtDuration(event.sample.idleMs) };
	return `<span class="chip tone-warn" data-cache-cause="${cause}" ${i18nAttrs(key, params)}>${esc(t(lang, { key, params }))}</span>`;
}

function eventRow(report: InsightReport, event: PrefixCacheEvent): string {
	const lang = report.lang;
	const sample = event.sample;
	const step = report.steps[event.stepIndex];
	// The compact step label of the timeline ticks; language-neutral like the flow text.
	const label = step === undefined ? "" : `T${step.turn} · S${step.stepInTurn}`;
	// The flow text is numbers and arrows only, so it needs no translation.
	const flow = t(lang, {
		key: "cache.eventFlow",
		params: {
			reusable: fmtTokens(sample.reusable),
			reused: fmtTokens(sample.reused),
			retention: formatPercent(sample.retention),
		},
	});
	const lost = fmtTokens(sample.lost);
	const cost =
		sample.lostCost === null
			? ""
			: chip({
					text: t(lang, { key: "cache.eventCost", params: { cost: fmtCost(sample.lostCost) } }),
					i18n: "cache.eventCost",
					params: { cost: fmtCost(sample.lostCost) },
				});
	const causes =
		sample.causes.length === 0
			? `<span class="chip" data-cache-cause="none" ${i18nAttrs("cache.cause.none")}>${esc(t(lang, { key: "cache.cause.none" }))}</span>`
			: sample.causes.map((cause) => causeChip(lang, cause, event, report)).join("");
	return `<div class="cache-event-row" data-cache-event="${event.stepIndex}" data-locate-step="${event.stepIndex}"><span class="event-clock">${step === undefined ? "—" : fmtClock(step.timestamp)}</span><span>${esc(label)}</span><span>${esc(flow)}</span>${chip({ text: t(lang, { key: "cache.eventLost", params: { lost } }), i18n: "cache.eventLost", params: { lost } })}${cost}${causes}</div>`;
}

function eventList(report: InsightReport): string {
	const lang = report.lang;
	const events = report.cache.events;
	if (events.length === 0) return "";
	const shown = events.slice(0, CACHE_EVENT_ROW_LIMIT);
	const rest = events.length - shown.length;
	return `<h3 ${i18nAttrs("cache.events", { count: events.length })}>${esc(t(lang, { key: "cache.events", params: { count: events.length } }))}</h3>
<div class="cache-events" data-cache-events>${shown.map((event) => eventRow(report, event)).join("")}</div>${rest > 0 ? `<p class="dim" ${i18nAttrs("common.omitted", { count: rest })}>${esc(t(lang, { key: "common.omitted", params: { count: rest } }))}</p>` : ""}`;
}

export function renderCacheCard(report: InsightReport): string {
	const lang = report.lang;
	const cache = report.cache;
	const body =
		cache.byModel.length === 0
			? `<p class="dim" data-empty="cache" ${i18nAttrs("cache.empty")}>${esc(t(lang, { key: "cache.empty" }))}</p>`
			: `<div class="throughput-grid cache-grid">
${tile(lang, "retention", "cache.retention", esc(formatPercent(cache.retention)), note(lang, "cache.retentionSub", { n: cache.evaluated }))}
${tile(lang, "bands", "cache.bands", esc(bandsText(cache)), bandStack(cache))}
${tile(lang, "lost", "cache.lost", esc(fmtTokens(cache.lostTokens)), lostShare(lang, cache))}
${tile(lang, "lostCost", "cache.lostCost", cache.lostCost === null ? "—" : esc(fmtCost(cache.lostCost)), note(lang, "cache.lostCostSub"))}
${tile(lang, "write", "cache.write", writeBadge(lang, cache.cacheWriteReported), note(lang, "cache.readWriteSub", { read: fmtTokens(cache.cacheReadTokens), write: fmtTokens(cache.cacheWriteTokens) }))}
</div>
${modelTable(report)}
${eventList(report)}
<p class="dim" ${i18nAttrs("cache.note")}>${esc(t(lang, { key: "cache.note" }))}</p>`;
	return section({ id: "cache", titleKey: "cache.title", lang, span: 6, body });
}

function lostShare(lang: Lang, cache: InsightReport["cache"]): string {
	// fmtShare already carries the percent sign and the dash for an empty denominator.
	return note(lang, "cache.lostSub", { p: fmtShare(cache.lostTokens, cache.reusableTokens) });
}

function writeBadge(lang: Lang, reported: boolean | null): string {
	if (reported === null) return "—";
	return reported
		? chip({ text: t(lang, { key: "cache.writeReported" }), tone: "ok", i18n: "cache.writeReported" })
		: chip({ text: t(lang, { key: "cache.writeNotReported" }), tone: "warn", i18n: "cache.writeNotReported" });
}
