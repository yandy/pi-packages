import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { asInteger, asNonEmptyString, asString, sanitizeFields, settingsSection } from "@yandy0725/pi-shared/settings";
import type { VisionThinkLevel } from "./think-level.js";

export interface VisionCompressionConfig {
	maxDim?: number;
	jpegQuality?: number;
}

export interface VisionConfig {
	/** "provider/modelId" or a fuzzy model name (e.g. "haiku", "qwen vl"). */
	model?: string;
	defaultThinkLevel?: ThinkingLevel | "off";
	compression?: VisionCompressionConfig;
}

export const THINK_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
] as const satisfies readonly VisionThinkLevel[];

function parseThinkLevel(value: unknown): VisionConfig["defaultThinkLevel"] {
	const level = asString(value);
	if (level === undefined || !THINK_LEVELS.includes(level as (typeof THINK_LEVELS)[number])) return undefined;
	return level as ThinkingLevel | "off";
}

function parseCompression(value: unknown): VisionCompressionConfig | undefined {
	const compression = sanitizeFields<VisionCompressionConfig>(value, {
		maxDim: (entry) => asInteger(entry, { min: 1, max: 10_000 }),
		jpegQuality: (entry) => asInteger(entry, { min: 1, max: 100 }),
	});
	if (compression.maxDim === undefined && compression.jpegQuality === undefined) return undefined;
	return compression;
}

/** Extract this package's settings from the host-merged global/project snapshot. */
export function resolveConfig(settings: unknown): VisionConfig {
	return sanitizeFields<VisionConfig>(settingsSection(settings, "pi-vision-tools"), {
		model: asNonEmptyString,
		defaultThinkLevel: parseThinkLevel,
		compression: parseCompression,
	});
}
