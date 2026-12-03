import { basename } from "node:path";
import type { ExtensionCommandContext, SessionEntry, ToolInfo } from "@earendil-works/pi-coding-agent";

/** The host action surface exists at runtime but is not on the public command-context type. */
interface HostActions {
	getAllTools?: () => ToolInfo[];
	getSettings?: () => { compaction?: { enabled?: boolean; reserveTokens?: number } };
}

import { SessionManager as SessionManagerClass } from "@earendil-works/pi-coding-agent";
import { parseSubagentRecordData, SUBAGENT_RECORD_CUSTOM_TYPE } from "@yandy0725/pi-shared/subagent-contract";
import { formatModelRef } from "@yandy0725/pi-shared/model";
import { type CommandReport, collectCommands } from "./activity/commands";
import { aggregateFiles, collectFileOps, type FileRow, type FileSort } from "./activity/files";
import { aggregateTools, collectToolExecutions, type ToolRow } from "./activity/tools";
import { collectFamily, type FamilyMember, type SubagentRecord, sortFamily } from "./family";
import type { ReadonlySessionManager, ReportMetadata, TruncationEntry, UsageReport } from "./model";
import {
	CATEGORY_ORDER,
	type CategoryId,
	TIMELINE_MAX_STEPS,
	USAGE_ROW_LIMIT,
	type CurrentContext,
	type Kpis,
	type Lang,
	type Msg,
} from "./model";
import type { Item } from "./session/categorize";
import { CACHE_EVENT_ROW_LIMIT, computePrefixCache, type PrefixCacheReport } from "./session/cache";
import { buildMilestones, collectEvents, type InsightEvent, type Milestone } from "./session/events";
import { computeSpeed, type SpeedReport } from "./session/speed";
import { applyDetailWindow, buildSteps, DETAIL_WINDOW_STEPS, type Step, type Turn } from "./session/steps";
import { computeTiming, type TimingReport } from "./session/timing";
import { allocateCost, collectUsageLedger, summarizeUsage } from "./session/usage";

export interface SessionReport {
	schema: 2;
	mode: "full" | "short";
	lang: Lang;
	metadata: ReportMetadata;
	kpis: Kpis;
	usage: UsageReport;
	steps: Step[];
	turns: Turn[];
	items: Item[];
	bodies: string[];
	events: InsightEvent[];
	milestones: Milestone[];
	currentContext: CurrentContext;
	timing: TimingReport;
	cache: PrefixCacheReport;
	speed: SpeedReport;
	tools: ToolRow[];
	files: FileRow[];
	commands: CommandReport;
	warnings: Msg[];
	truncation: TruncationEntry[];
}

export interface InsightReport extends SessionReport {
	generatedAt: string;
	family: { members: FamilyMember[]; children: Array<{ member: FamilyMember; report: InsightReport }> };
}

const DEFAULT_RESERVE_TOKENS = 16_384;
const BODY_CAPS: Partial<Record<CategoryId, number>> = {
	toolResults: 4000,
	toolCalls: 2000,
	answers: 8000,
	reasoning: 8000,
};

export interface SessionInput {
	manager: ReadonlySessionManager;
	cwd: string;
	mode: "full" | "short";
	lang: Lang;
	bodyScale?: number;
	detailSteps?: number;
	model?: string;
	thinkingLevel?: string;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
	toolInfos?: readonly ToolInfo[];
	window: number;
	maxTokens: number;
	reserveTokens: number;
	reserveEnabled: boolean;
	family?: InsightReport["family"];
}

function applyBodyCaps(items: readonly Item[], bodies: string[], truncation: TruncationEntry[], scale = 1): void {
	const buckets = new Map<string, Map<number, number>>();
	for (const item of items) {
		if (item.textIndex === null) continue;
		const cap = Math.max(200, Math.round((BODY_CAPS[item.category] ?? 8000) * scale));
		const text = bodies[item.textIndex];
		if (text === undefined || text.length <= cap) continue;
		bodies[item.textIndex] = text.slice(0, cap);
		item.truncated = true;
		item.originalLength = text.length;
		let bucket = buckets.get(item.category);
		if (bucket === undefined) {
			bucket = new Map<number, number>();
			buckets.set(item.category, bucket);
		}
		bucket.set(item.textIndex, text.length);
	}
	for (const [category, bucket] of buckets) {
		truncation.push({ kind: "body", limit: BODY_CAPS[category as CategoryId] ?? 8000, actual: bucket.size });
	}
}

function emptySums(): Record<CategoryId, number> {
	const sums = {} as Record<CategoryId, number>;
	for (const id of CATEGORY_ORDER) sums[id] = 0;
	return sums;
}

function currentContextOf(input: {
	usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	steps: readonly Step[];
	finalEstimate: number;
	finalSums: Record<CategoryId, number>;
	window: number;
	reserveTokens: number;
	reserveEnabled: boolean;
	maxTokens: number;
}): CurrentContext {
	// The active state after the last entry is what the next request will carry.
	const categories = emptySums();
	for (const id of CATEGORY_ORDER) categories[id] = input.finalSums[id] ?? 0;
	const last = input.steps.at(-1);

	let tokens: number | null = input.usage?.tokens ?? null;
	let estimated = false;
	if (tokens === null) {
		const base = last?.actual?.prompt ?? last?.estimatedTotal ?? 0;
		tokens = Math.max(0, base + (input.finalEstimate - (last?.estimatedTotal ?? 0)));
		estimated = true;
	}
	const window = input.usage?.contextWindow ?? input.window;
	const percent = window > 0 && tokens !== null ? Math.round((tokens / window) * 1000) / 10 : null;
	return {
		tokens,
		estimated,
		window,
		percent,
		categories,
		reserveTokens: input.reserveTokens,
		reserveEnabled: input.reserveEnabled,
		maxTokens: input.maxTokens,
		unknownSystem: (input.steps.at(-1)?.system ?? null) === null,
	};
}

function kpisOf(args: {
	usage: UsageReport;
	timing: TimingReport;
	steps: readonly Step[];
	turns: readonly Turn[];
	toolRows: readonly ToolRow[];
	members: readonly FamilyMember[];
}): Kpis {
	const { usage, timing, steps, turns, toolRows, members } = args;
	return {
		tokens: usage.total.total,
		prompt: usage.total.prompt,
		output: usage.total.output,
		cost: usage.total.cost,
		costBasis: usage.total.costBasis,
		cacheHitRate: usage.total.cacheHitRate,
		modelCalls: steps.length,
		turns: turns.length,
		toolCalls: toolRows.reduce((sum, row) => sum + row.calls, 0),
		activeMs: timing.activeMs,
		modelMs: timing.modelMs,
		toolMs: timing.toolMs,
		subagents: members.length,
		forwardedPrompt: usage.forwardedSubagents.prompt,
		forwardedCost: usage.forwardedSubagents.cost,
	};
}

/** Build everything a single session contributes, independent of how it was loaded. */
export function buildSessionReport(input: SessionInput): SessionReport {
	const entries = input.manager.getEntries();
	const branch = input.manager.getBranch();
	const warnings: Msg[] = [];
	const truncation: TruncationEntry[] = [];

	const { steps, items, bodies, turns, finalEstimate, finalSums, stepItemIds } = buildSteps({
		branch,
		mode: input.mode,
	});
	allocateCost(steps);

	const ledger = collectUsageLedger(entries);
	const usage = summarizeUsage(ledger);
	for (const warning of ledger.warnings) warnings.push({ key: "warning.usageMalformed", params: { detail: warning } });

	const executions = collectToolExecutions({ entries, steps });
	const timing = computeTiming({ entries: branch, steps, executions });

	const records = parseSubagentRecords(entries);

	// Short mode carries no raw text: the delegation description is the only field that must go.
	const subagentRecords = input.mode === "short" ? records.map((record) => ({ ...record, description: "" })) : records;
	const events = collectEvents({ entries, steps, subagentRecords });
	const { milestones, byStep } = buildMilestones(events, steps);
	for (const [stepIndex, eventIds] of byStep) {
		const step = steps[stepIndex];
		if (step) step.eventIds = eventIds;
	}
	// Speed's cache groups read step.prefixCache, so the prefix pass has to run first.
	const cache = computePrefixCache({ entries, steps, events });
	const speed = computeSpeed({ steps });
	const detailSteps = input.detailSteps ?? DETAIL_WINDOW_STEPS;
	applyDetailWindow(steps, stepItemIds, detailSteps);

	const files = aggregateFiles(collectFileOps({ entries, steps }), "lines" as FileSort);
	const commands = collectCommands({ entries, steps, mode: input.mode });
	const tools = aggregateTools(executions, input.toolInfos ?? [], steps.length);

	applyBodyCaps(items, bodies, truncation, input.bodyScale ?? 1);
	const hiddenDetails = steps.filter((step) => !step.hasDetails).length;
	if (hiddenDetails > 0) truncation.push({ kind: "stepDetails", limit: detailSteps, actual: hiddenDetails });
	if (usage.items.length > USAGE_ROW_LIMIT) {
		truncation.push({ kind: "usageRows", limit: USAGE_ROW_LIMIT, actual: usage.items.length });
	}
	// `actual` is the number of dropped rows, which is how the notes phrase it.
	// The per-request table lists the same window as the timeline.
	if (steps.length > TIMELINE_MAX_STEPS) {
		truncation.push({ kind: "rows", limit: TIMELINE_MAX_STEPS, actual: steps.length - TIMELINE_MAX_STEPS });
	}
	if (cache.events.length > CACHE_EVENT_ROW_LIMIT) {
		truncation.push({ kind: "rows", limit: CACHE_EVENT_ROW_LIMIT, actual: cache.events.length - CACHE_EVENT_ROW_LIMIT });
	}

	const first = entries[0]?.timestamp ?? new Date(0).toISOString();
	const last = entries.at(-1)?.timestamp ?? first;
	const lastAssistant = [...branch]
		.reverse()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	const metadata: ReportMetadata = {
		id: input.manager.getSessionId(),
		...(input.manager.getSessionName() === undefined ? {} : { name: input.manager.getSessionName() }),
		cwd: input.cwd,
		...(input.manager.getSessionFile() === undefined ? {} : { filePath: input.manager.getSessionFile() }),
		...(input.model === undefined ? {} : { model: input.model }),
		thinkingLevel: input.thinkingLevel ?? input.manager.buildSessionProjection().thinkingLevel,
		startedAt: first,
		endedAt: last,
		branchEntries: branch.length,
		totalEntries: entries.length,
	};
	if (lastAssistant?.type === "message" && lastAssistant.message.role === "assistant" && metadata.model === undefined) {
		metadata.model = formatModelRef({
			provider: lastAssistant.message.provider,
			id: lastAssistant.message.responseModel ?? lastAssistant.message.model,
		});
	}

	const currentContext = currentContextOf({
		usage: input.contextUsage,
		steps,
		finalEstimate,
		finalSums,
		window: input.window,
		reserveTokens: input.reserveTokens,
		reserveEnabled: input.reserveEnabled,
		maxTokens: input.maxTokens,
	});

	if (steps.length > 0 && steps[0]?.system === null) {
		warnings.push({ key: "warning.noSystem" });
	}
	const members = input.family?.members ?? [];
	for (const member of members) {
		if (!member.child) warnings.push({ key: "warning.brokenChild", params: { id: member.id } });
	}

	return {
		schema: 2,
		mode: input.mode,
		lang: input.lang,
		metadata,
		kpis: kpisOf({ usage, timing, steps, turns, toolRows: tools, members }),
		usage,
		steps,
		turns,
		items,
		bodies,
		events,
		milestones,
		currentContext,
		timing,
		cache,
		speed,
		tools,
		files,
		commands,
		warnings,
		truncation,
	};
}

function childSessionOf(
	filePath: string,
): { child: import("./family").ChildSession; manager: ReadonlySessionManager } | undefined {
	let manager: ReadonlySessionManager;
	try {
		manager = SessionManagerClass.open(filePath);
	} catch {
		return undefined;
	}
	const header = manager.getHeader();
	if (header === undefined || header === null) return undefined;
	const entries = manager.getEntries();
	const branch = manager.getBranch();
	const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
	const briefText =
		firstUser?.type === "message" && firstUser.message.role === "user"
			? typeof firstUser.message.content === "string"
				? firstUser.message.content
				: ""
			: undefined;
	const records = parseSubagentRecords(entries);

	return {
		manager,
		child: {
			id: header.id,
			...(header.parentSession === undefined ? {} : { parentId: header.parentSession }),
			...(briefText === undefined ? {} : { brief: briefText.slice(0, 160) }),
			steps: branch.filter((entry) => entry.type === "message" && entry.message.role === "assistant").length,
			records,
		},
	};
}

function trimSessionId(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	return value.endsWith(".jsonl") ? basename(value, ".jsonl") : value;
}

function parseSubagentRecords(entries: readonly SessionEntry[]): SubagentRecord[] {
	const records: SubagentRecord[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SUBAGENT_RECORD_CUSTOM_TYPE) continue;
		// 共享 parser 负责脏载荷：缺 id/status 的记录被跳过，可选字段要么入表、要么用文档化默认值；
		// `startedAt` 只在非数字时回落到条目自身的时间戳，数值（含 NaN）按写入方的 typeof 规则原样保留，
		// 报告在把时间戳用于时间线前过滤非有限值。
		const parsed = parseSubagentRecordData(entry.data, Date.parse(entry.timestamp));
		if (parsed === undefined) continue;
		records.push(parsed);
	}
	return records;
}

/** Build the full report for the current session, including its agent family. */
export function buildReport(
	ctx: ExtensionCommandContext,
	options: { mode: "full" | "short"; lang: Lang; generatedAt?: Date; bodyScale?: number; detailSteps?: number },
): InsightReport {
	const generatedAt = (options.generatedAt ?? new Date()).toISOString();
	const contextUsage = ctx.getContextUsage();
	const actions = ctx as ExtensionCommandContext & HostActions;
	const settings = actions.getSettings?.() ?? {};
	const compaction = settings.compaction ?? {};
	const window = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const reserveTokens = compaction.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
	const reserveEnabled = compaction.enabled !== false;
	const maxTokens = ctx.model?.maxTokens ?? 0;
	const toolInfos = actions.getAllTools?.() ?? [];

	const parentManager = ctx.sessionManager;
	const records = parseSubagentRecords(parentManager.getEntries());

	const parentId = parentManager.getSessionId();
	const parentFile = parentManager.getSessionFile();
	const loaded = new Map<string, ReadonlySessionManager>();
	const { members, warnings } = collectFamily({
		parentSessionId: parentId,
		records,
		mode: options.mode,
		loadChild: (outputFile, expectedParent) => {
			const opened = childSessionOf(outputFile);
			if (opened === undefined) return undefined;
			const headerParent = trimSessionId(opened.manager.getHeader()?.parentSession);
			const accepted =
				headerParent === expectedParent ||
				opened.child.parentId === expectedParent ||
				(expectedParent === parentId &&
					(headerParent === trimSessionId(parentFile) || opened.child.parentId === parentFile));
			if (!accepted) return { ...opened.child, parentId: "mismatch" };
			loaded.set(opened.child.id, opened.manager);
			return opened.child;
		},
	});

	const sorted = sortFamily(members);
	const report = buildSessionReport({
		manager: parentManager,
		cwd: ctx.cwd,
		mode: options.mode,
		lang: options.lang,
		bodyScale: options.bodyScale ?? 1,
		detailSteps: options.detailSteps ?? DETAIL_WINDOW_STEPS,
		...(ctx.model === undefined ? {} : { model: formatModelRef({ provider: ctx.model.provider, id: ctx.model.id }) }),
		thinkingLevel: ctx.thinkingLevel,
		...(contextUsage === undefined ? {} : { contextUsage }),
		toolInfos,
		window,
		maxTokens,
		reserveTokens,
		reserveEnabled,
		family: { members: sorted, children: [] },
	});

	report.warnings.push(...warnings);

	const children: InsightReport["family"]["children"] = [];
	for (const member of sorted) {
		const manager = loaded.get(member.id);
		if (manager === undefined) continue;
		const childReport = buildSessionReport({
			manager,
			cwd: ctx.cwd,
			mode: options.mode,
			lang: options.lang,
			thinkingLevel: manager.buildSessionProjection().thinkingLevel,
			window,
			maxTokens,
			reserveTokens,
			reserveEnabled,
			family: { members: [], children: [] },
		});
		children.push({ member, report: { ...childReport, generatedAt, family: { members: [], children: [] } } });
	}

	return { ...report, generatedAt, family: { members: sorted, children } };
}
