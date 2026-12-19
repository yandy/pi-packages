import { StringEnum } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatModelRef } from "@yandy0725/pi-shared/model";
import { Type } from "typebox";
import { compressImage, readCompressionSettings } from "./src/compress.js";
import { resolveConfig, THINK_LEVELS, type VisionConfig } from "./src/config.js";
import { type DecodedImage, decodeImage } from "./src/image.js";
import { effectiveThinkLevel, thinkLevelToOptions, type VisionThinkLevel } from "./src/think-level.js";
import { callingModelHasVision, footerLabel } from "./src/state.js";
import { callVision, resolveVisionModel } from "./src/vision.js";

const TOOL_NAME = "describe_image";
const STATUS_KEY = "pi-vision";

export default function (pi: ExtensionAPI) {
	let config: VisionConfig = {};
	let toolActive = false;

	const refresh = (ctx: ExtensionContext) => {
		toolActive = !callingModelHasVision(ctx.model);
		const current = pi.getActiveTools();
		if (toolActive && !current.includes(TOOL_NAME)) {
			pi.setActiveTools([...current, TOOL_NAME]);
		} else if (!toolActive && current.includes(TOOL_NAME)) {
			pi.setActiveTools(current.filter((t) => t !== TOOL_NAME));
		}
		if (ctx.hasUI) {
			const label = footerLabel(toolActive, resolveVisionModel(ctx.modelRegistry, config));
			ctx.ui.setStatus(STATUS_KEY, label);
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		config = resolveConfig(pi.getSettings());
		refresh(ctx);
	});
	pi.on("model_select", async (_event, ctx) => {
		refresh(ctx);
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: "Describe Image",
		description:
			"Analyze an image by delegating to a vision-capable model, so callers without vision can understand images.",
		promptSnippet: "Analyze an image via a vision model (for callers without vision)",
		promptGuidelines: [
			"Use describe_image when you need to understand an image you cannot see (the calling model lacks vision).",
			"Set compress:false when you need pixel-perfect accuracy (reading coordinates, tiny UI elements).",
			"Set thinkLevel:'high'/'xhigh' for complex visual analysis (architecture diagrams, bug hunting).",
		],
		parameters: Type.Object({
			image_path: Type.String({ description: "File path, data: URL, or raw base64 (>100 chars)." }),
			prompt: Type.String({
				description: "Instruction for the vision model, e.g. 'describe', 'extract text', 'find the bug'.",
			}),
			compress: Type.Optional(
				Type.Boolean({ default: true, description: "Compress image before sending (default true)." }),
			),
			thinkLevel: Type.Optional(
				StringEnum(THINK_LEVELS, {
					description: "Vision model thinking effort. Default: settings defaultThinkLevel, else off.",
				}),
			),
		}),
		renderCall(args, theme) {
			const p = args as { image_path?: string; prompt?: string };
			const target = p.image_path ? (p.image_path.length > 40 ? `${p.image_path.slice(0, 37)}...` : p.image_path) : "...";
			return new Text(
				theme.fg("toolTitle", theme.bold("describe_image ")) +
					theme.fg("accent", target) +
					theme.fg("dim", ` · ${p.prompt?.slice(0, 30) ?? ""}`),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content?.[0];
			const body = text?.type === "text" ? text.text : "";
			const lines = body.split("\n");
			if (!expanded) {
				const preview = lines.slice(0, 6);
				if (lines.length > 6) preview.push(theme.fg("dim", `... ${lines.length - 6} more lines · ctrl+o to expand`));
				return new Text(preview.join("\n"), 0, 0);
			}
			return new Text(body, 0, 0);
		},
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!toolActive) {
				const reason = callingModelHasVision(ctx.model)
					? "the calling model can see images itself"
					: "the tool is not active for the current model";
				return {
					content: [{ type: "text", text: `describe_image is inactive: ${reason}.` }],
					details: { error: "disabled" },
					isError: true,
				};
			}
			const p = params as { image_path: string; prompt: string; compress?: boolean; thinkLevel?: VisionThinkLevel };

			const resolved = resolveVisionModel(ctx.modelRegistry, config);
			if (!resolved.ok) {
				return { content: [{ type: "text", text: resolved.error }], details: { error: resolved.error }, isError: true };
			}

			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(resolved.model);
			if (!auth.ok || !auth.apiKey) {
				const msg = auth.ok
					? `No API key for ${formatModelRef({ provider: resolved.model.provider, id: resolved.model.id })}`
					: auth.error;
				return { content: [{ type: "text", text: msg }], details: { error: msg }, isError: true };
			}

			onUpdate?.({ content: [{ type: "text", text: "Decoding image..." }], details: {} });

			let image: DecodedImage;
			try {
				image = await decodeImage(p.image_path);
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				return { content: [{ type: "text", text: `Image decode failed: ${msg}` }], details: { error: msg }, isError: true };
			}

			const doCompress = p.compress !== false;
			let compressed = false;
			let mimeType = image.mimeType;
			if (doCompress) {
				onUpdate?.({ content: [{ type: "text", text: "Compressing..." }], details: {} });
				const out = await compressImage(image, readCompressionSettings(config));
				compressed = out !== image;
				mimeType = out.mimeType;
				image = out;
			}

			onUpdate?.({ content: [{ type: "text", text: "Analyzing image..." }], details: {} });

			const thinkLevel = effectiveThinkLevel(p.thinkLevel, config.defaultThinkLevel);
			const thinkLevelOptions = thinkLevelToOptions(thinkLevel);
			const result = await callVision(
				{
					model: resolved.model,
					auth: { apiKey: auth.apiKey, headers: auth.headers },
					prompt: p.prompt,
					images: [image],
					reasoning: thinkLevelOptions,
					signal: signal ?? undefined,
				},
				complete,
			);

			if (result.errorMessage) {
				return {
					content: [{ type: "text", text: `Vision model error: ${result.errorMessage}` }],
					details: {
						error: result.errorMessage,
						model: formatModelRef({ provider: resolved.model.provider, id: resolved.model.id }),
					},
					isError: true,
				};
			}

			return {
				content: [{ type: "text", text: result.text }],
				details: {
					model: formatModelRef({ provider: resolved.model.provider, id: resolved.model.id }),
					usage: result.usage,
					compressed,
					mimeType,
					thinkLevel,
				},
			};
		},
	});

	pi.registerCommand("vision", {
		description: "Show the resolved vision model and describe_image status (/vision | /vision status)",
		handler: async (args, ctx) => {
			const sub = args.trim().split(/\s+/).filter(Boolean)[0];

			if (!sub || sub === "status") {
				const resolved = resolveVisionModel(ctx.modelRegistry, config);
				const target = !config.model
					? "(unconfigured)"
					: resolved.ok
						? formatModelRef({ provider: resolved.model.provider, id: resolved.model.id })
						: `${config.model} (unresolved)`;
				const lines = [
					`vision: ${target}`,
					`default think level: ${config.defaultThinkLevel ?? "off (built-in)"}`,
					`active: ${toolActive ? "yes" : "no"} (calling model has vision: ${callingModelHasVision(ctx.model) ? "yes" : "no"})`,
				];
				if (!resolved.ok) lines.push(resolved.error);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			ctx.ui.notify(
				"Usage: /vision [status]\nConfigure extensionSettings.pi-vision-tools in settings.json, then run /reload.",
				"warning",
			);
		},
	});
}
