import { fmtClock, fmtTokens } from "../format";
import { t } from "../i18n";
import { type CategoryId, type Lang, ROW_LIMIT } from "../model";
import type { InsightReport } from "../report";
import type { Item } from "../session/categorize";
import type { Step } from "../session/steps";
import { categoryLabel, groupLabelKey } from "./categories";
import { esc } from "./escape";
import { i18nAttrs, section } from "./layout";

const STEP_PICK_MAX = 500;

const GROUP_OF: Record<CategoryId, CategoryId> = {
	systemBase: "systemBase",
	systemTools: "systemBase",
	systemProject: "systemBase",
	systemSkills: "systemBase",
	systemDocs: "systemBase",
	systemOther: "systemBase",
	toolDefinitions: "toolDefinitions",
	user: "user",
	injected: "injected",
	skillInjections: "skillInjections",
	compaction: "compaction",
	reasoning: "answers",
	answers: "answers",
	toolCalls: "toolCalls",
	toolResults: "toolResults",
	unattributed: "unattributed",
};

const GROUPS: readonly CategoryId[] = [
	"systemBase",
	"toolDefinitions",
	"user",
	"injected",
	"skillInjections",
	"compaction",
	"answers",
	"toolCalls",
	"toolResults",
	"unattributed",
];

function groupLabel(lang: Lang, group: CategoryId): string {
	return t(lang, { key: groupLabelKey(group) });
}

/**
 * Items of one step, expanded from its id ranges. A step's item list is the accumulated
 * context, so it is a large subset of the whole session: filtering every item against every
 * range costs O(items x ranges) per call, and the browser asks for the same step a dozen
 * times (index rows, panel, DNA). One id index resolves a step in O(items in that step).
 */
function itemsOfStep(step: Step, byId: ReadonlyMap<number, Item>): Item[] {
	const items: Item[] = [];
	for (const [start, end] of step.itemRanges) {
		for (let id = start; id <= end; id++) {
			const item = byId.get(id);
			if (item !== undefined) items.push(item);
		}
	}
	return items;
}

/** Group a step's items by browser group once; the index, the panel and the DNA all read it. */
function groupItems(items: readonly Item[]): Map<CategoryId, Item[]> {
	const groups = new Map<CategoryId, Item[]>();
	for (const item of items) {
		const group = GROUP_OF[item.category];
		const list = groups.get(group);
		if (list === undefined) groups.set(group, [item]);
		else list.push(item);
	}
	return groups;
}

function preview(report: InsightReport, item: Item): string {
	if (item.textIndex === null) return "";
	const text = report.bodies[item.textIndex] ?? "";
	return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

function toolSource(report: InsightReport, tag: string): { source: string; label: string } | undefined {
	const tool = report.tools.find((row) => row.name === tag);
	if (tool === undefined) return undefined;
	return { source: tool.source, label: tool.sourceLabel };
}

function rowHtml(report: InsightReport, item: Item): string {
	const lang = report.lang;
	const source = item.kind === "toolDefinition" ? toolSource(report, item.tag) : undefined;
	const chips = [
		item.kind === "toolResult" || item.block === "toolCall" ? `<span class="tag">${esc(item.tag)}</span>` : "",
		item.skillName === undefined
			? ""
			: `<span class="tag">${esc(t(lang, { key: "browser.skillTag", params: { name: item.skillName } }))}</span>`,
		item.isError === true ? `<span class="flag">✕</span>` : "",
		source === undefined
			? ""
			: `<span class="tag" data-tool-source="${source.source}">${esc(source.label || source.source)}</span>`,
	].join("");
	const kindAttr = item.block === undefined ? "" : ` data-kind="${item.block}"`;
	// 一次 preview：先前同一段文本算了两遍（搜索索引 + 可见预览），正文越长越贵。
	const previewText = preview(report, item);
	const search = `${item.tag} ${previewText}`.toLowerCase();
	const body =
		item.textIndex === null || report.mode === "short"
			? `<p class="dim" data-empty="browser-body">${t(lang, { key: "empty.shortNoBody" })}</p>`
			: `<pre class="body">${esc(report.bodies[item.textIndex] ?? "")}</pre>`;
	const clock = item.timestamp === undefined ? "—" : fmtClock(item.timestamp);
	const errorClass = item.isError === true ? " is-error" : "";
	return `<details class="item-row${errorClass}" data-item="${item.id}" data-cat="${item.category}"${kindAttr} data-search="${esc(search)}"><summary><span class="tag">${esc(categoryLabel(lang, item.category))}</span>${chips}<span class="item-preview dim">${esc(previewText)}</span><span class="item-meta dim">≈${fmtTokens(item.tokens)} · ${esc(clock)}</span>${item.truncated === true ? ` <span class="flag">${esc(t(lang, { key: "browser.truncated", params: { chars: item.originalLength ?? 0 } }))}</span>` : ""}</summary>${body}</details>`;
}

function indexRow(report: InsightReport, step: Step, group: CategoryId, list: readonly Item[]): string {
	const tokens = list.reduce((sum, item) => sum + item.tokens, 0);
	const share = step.estimatedTotal > 0 ? (tokens / step.estimatedTotal) * 100 : 0;
	const delta = step.delta[group] ?? 0;
	const badge =
		delta === 0 ? "" : `<span class="tag" data-delta="${group}">${delta > 0 ? "+" : ""}${fmtTokens(delta)}</span>`;
	return `<button type="button" class="idx-row" data-cat-index="${group}" data-cat-row="${group}" data-count="${list.length}" data-tokens="${tokens}" data-share="${share.toFixed(1)}"><span class="dot" style="background:var(--${group})"></span><span class="idx-label" ${i18nAttrs(groupLabelKey(group))}>${esc(groupLabel(report.lang, group))}</span><span class="idx-count dim">${list.length}</span><span class="idx-value">≈${fmtTokens(tokens)}</span><span class="idx-share dim">${share === 0 ? "—" : `${share.toFixed(1)}%`}</span>${badge}</button>`;
}

function panelOf(
	report: InsightReport,
	step: Step,
	selected: boolean,
	items: readonly Item[],
	grouped: ReadonlyMap<CategoryId, Item[]>,
): string {
	const lang = report.lang;
	const groups = GROUPS.map((group) => {
		const all = grouped.get(group) ?? [];
		if (all.length === 0) return "";
		const list = all.slice(0, ROW_LIMIT);
		const rest = all.slice(ROW_LIMIT, ROW_LIMIT * 10);
		const tokens = all.reduce((sum, item) => sum + item.tokens, 0);
		const rows = list.map((item) => rowHtml(report, item)).join("");
		const more =
			rest.length > 0
				? `<details data-more="${group}"><summary>${t(lang, { key: "common.omitted", params: { count: rest.length } })}</summary>${rest.map((item) => rowHtml(report, item)).join("")}</details>`
				: "";
		return `<h4 data-cat-section="${group}">${esc(groupLabel(lang, group))} <span class="dim">${t(lang, { key: "browser.items", params: { count: all.length } })} · ≈${fmtTokens(tokens)}</span></h4>${rows}${more}`;
	}).join("");
	const empty =
		items.length === 0
			? `<p class="dim" data-empty="browser">${step.hasDetails ? t(lang, { key: "empty.browserStep" }) : t(lang, { key: "empty.browserWindow" })}</p>`
			: "";
	return `<div data-browser-panel="${step.index}"${selected ? "" : " hidden"}><p class="dim">${t(lang, { key: "browser.stepMeta", params: { t: step.turn, s: step.stepInTurn, total: fmtTokens(step.estimatedTotal), actual: step.actual === undefined ? "—" : fmtTokens(step.actual.prompt) } })}</p>${empty}${groups}</div>`;
}

function dnaList(report: InsightReport, items: readonly Item[]): string {
	const lang = report.lang;
	const reversed = [...items].reverse();
	const rows = reversed
		.map(
			(item, index) =>
				`<div class="item-row" data-dna-item="${item.id}"><span class="tag" style="border-color:var(--${item.category})">${esc(categoryLabel(lang, item.category))}</span><span class="dim" data-dna-index="${reversed.length - index}">#${reversed.length - index}</span> ${esc(item.tag)} <span class="dim">≈${fmtTokens(item.tokens)}</span></div>`,
		)
		.join("");
	return `<div data-dna-list hidden>${rows || `<p class="dim">${t(lang, { key: "empty.none" })}</p>`}</div>`;
}

export function renderBrowser(report: InsightReport): string {
	const lang = report.lang;
	const steps = report.steps;
	if (steps.length === 0) {
		return section({
			id: "browser",
			titleKey: "browser.title",
			lang,
			body: `<p class="dim" data-empty="browser">${t(lang, { key: "empty.browserStep" })}</p>`,
		});
	}
	const recent = steps.slice(-STEP_PICK_MAX);
	const withEvents = steps.filter((step) => step.eventIds.length > 0);
	const selectable = [...new Map([...recent, ...withEvents].map((step) => [step.index, step])).values()].sort(
		(a, b) => a.index - b.index,
	);
	const options = selectable
		.map(
			(step) =>
				`<option value="${step.index}"${step === steps.at(-1) ? " selected" : ""}>${esc(t(lang, { key: "browser.pickLabel", params: { t: step.turn, s: step.stepInTurn } }))}${step.hasDetails ? "" : " (Σ)"}</option>`,
		)
		.join("");
	const current = steps[steps.length - 1];
	if (current === undefined) return "";
	// 服务端只渲染当前（最后）一步：索引、面板与 DNA 共用这一份展开与分组结果。
	const byId = new Map(report.items.map((item) => [item.id, item] as const));
	const currentItems = itemsOfStep(current, byId);
	const grouped = groupItems(currentItems);
	const index = GROUPS.map((group) => indexRow(report, current, group, grouped.get(group) ?? [])).join("");
	const panel = panelOf(report, current, true, currentItems, grouped);
	const dna = dnaList(report, currentItems);
	const missing = steps.filter((step) => !step.hasDetails).length;
	const windowNote =
		missing > 0
			? `<p class="dim" data-window-note>${t(lang, { key: "browser.windowNote", params: { count: missing } })}</p>`
			: "";

	const body = `<div class="toolbar">
<label class="dim"><span ${i18nAttrs("browser.step")}>${t(lang, { key: "browser.step" })}</span> <select data-browser-step>${options}</select></label>
<button type="button" data-toggle="dna" data-value="dna" aria-pressed="false" ${i18nAttrs("toggle.dna")}>${t(lang, { key: "toggle.dna" })}</button>
<button type="button" data-toggle="mode" data-value="total" aria-pressed="true" ${i18nAttrs("toggle.total")}>${t(lang, { key: "toggle.total" })}</button>
<button type="button" data-toggle="mode" data-value="delta" aria-pressed="false" ${i18nAttrs("toggle.delta")}>${t(lang, { key: "toggle.delta" })}</button>
<input type="search" data-filter-group="items" placeholder="${esc(t(lang, { key: "browser.search" }))}">
</div>
${windowNote}
<div class="browser">
<aside class="browser-index" data-browser-index><div class="kpi-label" ${i18nAttrs("browser.index")}>${t(lang, { key: "browser.index" })}</div>${index}</aside>
<div class="browser-main">
<div class="browser-scroll" data-browser-panels>${panel}</div>
${dna}
</div>
</div>`;

	return section({ id: "browser", titleKey: "browser.title", lang, body });
}
