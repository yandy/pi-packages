import { writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CLIENT_RUNTIME } from "./client/runtime";
import type { Lang } from "./model";
import { renderActivity } from "./render/activity";
import { renderBrowser } from "./render/browser";
import { renderCurrentContext } from "./render/context";
import { renderDocument } from "./render/document";
import { renderCacheCard } from "./render/cache";
import { renderEvents } from "./render/events";
import { renderFamily } from "./render/family";
import { renderOverview } from "./render/overview";
import { buildPayload } from "./render/payload";
import { renderSpeedCard } from "./render/speed";
import { renderTimelineSection } from "./render/timeline";
import { renderTimingCard } from "./render/timing";
import { renderTokens } from "./render/tokens";
import { buildReport } from "./report";
import { DETAIL_WINDOW_STEPS } from "./session/steps";

export interface InsightArgs {
	path?: string;
	mode: "full" | "short";
	lang?: Lang;
}

const USAGE = "usage: /insight [--short] [--lang en|zh] [output.html]";
const HTML_BUDGET_BYTES = 16 * 1024 * 1024;

/** Ordered degradation: shrink the per-step detail window, then the body caps. */
const DEGRADATION_PHASES: ReadonlyArray<{ scale: number; detailSteps: number }> = [
	{ scale: 1, detailSteps: DETAIL_WINDOW_STEPS },
	{ scale: 0.5, detailSteps: DETAIL_WINDOW_STEPS },
	{ scale: 0.25, detailSteps: 100 },
	{ scale: 0, detailSteps: 30 },
];

export function parseInsightArgs(args: string): InsightArgs {
	const tokens = args.trim().length === 0 ? [] : args.trim().split(/\s+/);
	let mode: "full" | "short" = "full";
	let lang: Lang | undefined;
	let path: string | undefined;
	let shortSeen = false;
	let langSeen = false;

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index] ?? "";
		if (token === "--short") {
			if (shortSeen) throw new Error(`duplicate --short\n${USAGE}`);
			shortSeen = true;
			mode = "short";
			continue;
		}
		if (token === "--lang") {
			if (langSeen) throw new Error(`duplicate --lang\n${USAGE}`);
			langSeen = true;
			const value = tokens[++index];
			if (value !== "en" && value !== "zh") throw new Error(`--lang expects en or zh\n${USAGE}`);
			lang = value;
			continue;
		}
		if (token.startsWith("-")) throw new Error(`unknown option ${token}; supported: --short, --lang\n${USAGE}`);
		if (path !== undefined) throw new Error(`only one output path is allowed\n${USAGE}`);
		path = token;
	}

	return { mode, ...(lang === undefined ? {} : { lang }), ...(path === undefined ? {} : { path }) };
}

export function langFromEnv(env: Record<string, string | undefined>): Lang | undefined {
	for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
		const value = env[name];
		if (typeof value === "string" && /^zh/i.test(value)) return "zh";
	}
	return undefined;
}

function filenameStem(value: string): string {
	return value.replace(/[^A-Za-z0-9_.-]/g, "_") || "session";
}

export function defaultInsightPath(ctx: ExtensionCommandContext): string {
	const sessionFile = ctx.sessionManager.getSessionFile();
	const stem = sessionFile ? basename(sessionFile, ".jsonl") : ctx.sessionManager.getSessionId();
	return join(ctx.cwd, `pi-insight-${filenameStem(stem)}.html`);
}

function hasConversation(ctx: ExtensionCommandContext): boolean {
	return ctx.sessionManager
		.getEntries()
		.some((entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"));
}

function bodyOf(report: ReturnType<typeof buildReport>): string {
	return [
		renderOverview(report),
		renderTokens(report),
		renderTimingCard(report),
		renderSpeedCard(report),
		renderCacheCard(report),
		renderCurrentContext(report),
		renderTimelineSection(report),
		renderBrowser(report),
		renderEvents(report),
		renderActivity(report),
		renderFamily(report),
	]
		.filter((part) => part.length > 0)
		.join("\n");
}

export async function runInsight(
	args: string,
	ctx: ExtensionCommandContext,
	options: { generatedAt?: Date; env?: Record<string, string | undefined> } = {},
): Promise<string> {
	await ctx.waitForIdle();
	if (!hasConversation(ctx)) {
		throw new Error("Nothing to report yet - start a conversation first");
	}
	const parsed = parseInsightArgs(args);
	const outputPath = parsed.path === undefined ? defaultInsightPath(ctx) : resolve(ctx.cwd, parsed.path);
	const lang = parsed.lang ?? langFromEnv(options.env ?? process.env) ?? "en";
	const generatedAt = options.generatedAt;
	const build = (bodyScale: number, detailSteps: number) => {
		const report = buildReport(ctx, {
			mode: parsed.mode,
			lang,
			bodyScale,
			detailSteps,
			...(generatedAt === undefined ? {} : { generatedAt }),
		});
		const render = (withBytesNote: boolean): string =>
			renderDocument({
				report: withBytesNote
					? report
					: { ...report, truncation: report.truncation.filter((entry) => entry.kind !== "bytes") },
				body: bodyOf(report),
				payload: buildPayload(report),
				runtime: CLIENT_RUNTIME,
			});
		return { report, render };
	};

	const [initial, ...fallbacks] = DEGRADATION_PHASES;
	let current = build(initial.scale, initial.detailSteps);
	let html = current.render(false);
	for (const phase of fallbacks) {
		if (Buffer.byteLength(html, "utf8") <= HTML_BUDGET_BYTES) break;
		current = build(phase.scale, phase.detailSteps);
		html = current.render(false);
	}
	const size = Buffer.byteLength(html, "utf8");
	if (size > HTML_BUDGET_BYTES) {
		current.report.truncation.push({ kind: "bytes", limit: HTML_BUDGET_BYTES, actual: size });
		html = current.render(true);
	}
	await writeFile(outputPath, html, "utf8");
	return outputPath;
}

export function registerInsightCommand(pi: ExtensionAPI): void {
	pi.registerCommand("insight", {
		description: "Generate an offline HTML insight report for this session (--short omits raw content)",
		handler: async (args, ctx) => {
			try {
				const outputPath = await runInsight(args, ctx);
				ctx.ui.notify(`Insight written to: ${outputPath}`, "info");
			} catch (error) {
				ctx.ui.notify(`Failed to generate insight: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
