import { fmtDuration, fmtTokens, formatTps } from "../format";
import { t } from "../i18n";
import type { Lang } from "../model";
import type { InsightReport } from "../report";
import type { SpeedStats } from "../session/speed";
import { esc } from "./escape";
import { chip, i18nAttrs, section } from "./layout";

type Head = [key: string, align: "" | "num"];

function note(lang: Lang, key: string): string {
	return `<span ${i18nAttrs(key)}>${esc(t(lang, { key }))}</span>`;
}

function cell(value: string): string {
	return `<td class="num">${esc(value)}</td>`;
}

/** The columns every breakdown after its first one shares. */
function statCells(stats: SpeedStats | null): string {
	if (stats === null) return cell("—").repeat(4);
	return [
		String(stats.requests),
		formatTps(stats.weightedTps),
		formatTps(stats.medianTps),
		stats.medianModelMs === null ? "—" : fmtDuration(stats.medianModelMs),
	]
		.map(cell)
		.join("");
}

const STAT_HEADS: Head[] = [
	["table.requests", "num"],
	["table.weightedTps", "num"],
	["table.medianTps", "num"],
	["table.medianLatency", "num"],
];

function table(lang: Lang, by: string, titleKey: string, heads: Head[], rows: string): string {
	const head = heads
		.map(([key, align]) => `<th${align === "num" ? ' class="num"' : ""} ${i18nAttrs(key)}>${esc(t(lang, { key }))}</th>`)
		.join("");
	return `<h3 ${i18nAttrs(titleKey)}>${esc(t(lang, { key: titleKey }))}</h3>
<table data-speed-by="${by}"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

function modelTable(report: InsightReport): string {
	const lang = report.lang;
	const speed = report.speed;
	if (speed.byModel.length < 2) return "";
	const rows = speed.byModel
		.map(
			(row) =>
				`<tr data-speed-model="${esc(row.model)}"><td>${row.model === "" ? note(lang, "cache.unknownModel") : esc(row.model)}</td>${cell(String(row.requests))}${cell(fmtTokens(row.output))}${cell(fmtDuration(row.modelMs))}${cell(formatTps(row.weightedTps))}${cell(formatTps(row.medianTps))}${cell(row.p95ModelMs === null ? "—" : fmtDuration(row.p95ModelMs))}</tr>`,
		)
		.join("");
	return table(
		lang,
		"model",
		"speed.byModel",
		[
			["table.model", ""],
			["table.requests", "num"],
			["table.output", "num"],
			["table.modelTime", "num"],
			["table.weightedTps", "num"],
			["table.medianTps", "num"],
			["table.p95Latency", "num"],
		],
		rows,
	);
}

function promptTable(report: InsightReport): string {
	const lang = report.lang;
	const rows = report.speed.byPromptBucket
		.map(
			(row) => `<tr data-speed-bucket="${esc(row.bucket.label)}"><td>${esc(row.bucket.label)}</td>${statCells(row)}</tr>`,
		)
		.join("");
	if (rows === "") return "";
	return table(lang, "prompt", "speed.byPrompt", [["table.promptBucket", ""], ...STAT_HEADS], rows);
}

function cacheTable(report: InsightReport): string {
	const lang = report.lang;
	const { hit, miss } = report.speed.byCacheState;
	if (hit === null && miss === null) return "";
	const group = (key: string, stats: SpeedStats | null): string =>
		`<tr data-speed-group="${esc(key)}"><td ${i18nAttrs(key)}>${esc(t(lang, { key }))}</td>${statCells(stats)}</tr>`;
	return table(
		lang,
		"cache",
		"speed.byCache",
		[["table.group", ""], ...STAT_HEADS],
		`${group("speed.group.hit", hit)}${group("speed.group.miss", miss)}`,
	);
}

export function renderSpeedCard(report: InsightReport): string {
	const lang = report.lang;
	const speed = report.speed;
	const meta =
		speed.sample === 0
			? ""
			: chip({
					text: t(lang, { key: "speed.sampleChip", params: { n: speed.sample } }),
					i18n: "speed.sampleChip",
					params: { n: speed.sample },
				});
	const body =
		speed.sample === 0
			? `<p class="dim" data-empty="speed" ${i18nAttrs("speed.empty")}>${esc(t(lang, { key: "speed.empty" }))}</p>`
			: `${modelTable(report)}
${promptTable(report)}
${cacheTable(report)}
<p class="dim" ${i18nAttrs("speed.note")}>${esc(t(lang, { key: "speed.note" }))}</p>`;
	return section({ id: "speed", titleKey: "speed.title", lang, span: 6, meta, body });
}
