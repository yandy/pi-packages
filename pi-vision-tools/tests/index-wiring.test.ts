import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/vision.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/vision.js")>();
	return { ...actual, callVision: async () => ({ text: "ok" }) };
});

vi.mock("../src/image.js", () => ({
	decodeImage: async () => ({ data: Buffer.from("x"), mimeType: "image/png" }),
}));

vi.mock("../src/compress.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/compress.js")>();
	return { ...actual, compressImage: vi.fn(async (image) => image) };
});

import visionExtension from "../index.js";
import { compressImage } from "../src/compress.js";
import { THINK_LEVELS } from "../src/config.js";

const compressImageMock = vi.mocked(compressImage);

// ---- fakes ---------------------------------------------------------------

function fakeModel(over: { id?: string; provider?: string; input?: string[] } = {}) {
	const id = over.id ?? "claude-haiku-4-5";
	return {
		id,
		name: id,
		provider: over.provider ?? "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: over.input ?? ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 1000,
	};
}

function fakeRegistry(models: any[] = []) {
	return {
		getAll: () => models,
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
	};
}

function settingsWith(section: unknown): unknown {
	return { extensionSettings: { "pi-vision-tools": section } };
}

function createHarness(initialSettings: unknown = {}) {
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
	const tools: any[] = [];
	const handlers: Record<string, Array<(event: any, ctx: any) => Promise<void> | void>> = {};
	const activeTools: string[] = [];
	const statuses: Record<string, string | undefined> = {};
	const notifications: Array<{ text: string; level: string }> = [];
	let settings = initialSettings;

	const getSettings = vi.fn(() => settings);
	const pi = {
		registerCommand: (name: string, opts: any) => {
			commands[name] = opts;
		},
		registerTool: (def: any) => {
			tools.push(def);
		},
		on: (event: string, handler: any) => {
			(handlers[event] ??= []).push(handler);
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			activeTools.length = 0;
			activeTools.push(...next);
		},
		getSettings,
	};

	visionExtension(pi as any);

	const ctx = (over: { model?: any; registry?: any } = {}) => ({
		hasUI: true,
		model: over.model,
		modelRegistry: over.registry ?? fakeRegistry(),
		ui: {
			notify: (text: string, level = "info") => {
				notifications.push({ text, level });
			},
			setStatus: (key: string, value: string | undefined) => {
				statuses[key] = value;
			},
		},
	});

	const sessionStart = async (over: { model?: any; registry?: any } = {}) => {
		for (const handler of handlers.session_start ?? []) await handler({}, ctx(over));
	};

	return {
		commands,
		tools,
		handlers,
		activeTools,
		statuses,
		notifications,
		getSettings,
		setSettings: (next: unknown) => {
			settings = next;
		},
		ctx,
		sessionStart,
	};
}

let agentDir = "";

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "vision-wiring-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	compressImageMock.mockClear();
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

// ---- tests ---------------------------------------------------------------

describe("settings loading", () => {
	it("does not read settings during extension factory, then reads them at session_start", async () => {
		const h = createHarness(settingsWith({ model: "haiku" }));
		expect(h.getSettings).not.toHaveBeenCalled();

		await h.sessionStart({ model: fakeModel({ input: ["text"] }) });
		expect(h.getSettings).toHaveBeenCalledTimes(1);
	});

	it("session_start applies the namespace model and defaultThinkLevel", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const callingModel = fakeModel({ input: ["text"] });
		const h = createHarness(settingsWith({ model: "haiku", defaultThinkLevel: "high" }));

		await h.sessionStart({ model: callingModel, registry });
		await h.commands.vision.handler("status", h.ctx({ model: callingModel, registry }));

		const text = h.notifications.at(-1)?.text ?? "";
		expect(text).toContain("anthropic/claude-haiku-4-5");
		expect(text).toContain("default think level: high");
	});

	it("uses compression values loaded at session_start during execute", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const callingModel = fakeModel({ input: ["text"] });
		const h = createHarness(
			settingsWith({ model: "haiku", compression: { maxDim: 800, jpegQuality: 70 } }),
		);
		await h.sessionStart({ model: callingModel, registry });

		const tool = h.tools.find((t) => t.name === "describe_image");
		const result = await tool.execute(
			"call-1",
			{ image_path: "does-not-matter.png", prompt: "hi" },
			undefined,
			undefined,
			h.ctx({ registry, model: callingModel }),
		);

		expect(result.isError).not.toBe(true);
		expect(compressImageMock).toHaveBeenCalledWith(expect.anything(), { maxDim: 800, jpegQuality: 70 });
	});

	it("activates the tool purely from the calling model, even with malformed settings", async () => {
		const h = createHarness(
			settingsWith({ model: 42, defaultThinkLevel: "ultra", compression: { maxDim: 0 } }),
		);

		await h.sessionStart({ model: fakeModel({ input: ["text"] }) });
		expect(h.activeTools).toContain("describe_image");

		await h.sessionStart({ model: fakeModel({ input: ["text", "image"] }) });
		expect(h.activeTools).not.toContain("describe_image");

		h.setSettings({ extensionSettings: null });
		await h.sessionStart({ model: fakeModel({ input: ["text"] }) });
		expect(h.activeTools).toContain("describe_image");
	});

	it("drives the footer indicator from the tool state and the resolved model", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const h = createHarness(settingsWith({ model: "haiku" }));

		await h.sessionStart({ model: fakeModel({ input: ["text"] }), registry });
		expect(h.statuses["pi-vision"]).toBe("👁 anthropic/claude-haiku-4-5");

		await h.sessionStart({ model: fakeModel({ input: ["text", "image"] }), registry });
		expect(h.statuses["pi-vision"]).toBeUndefined();
	});
});

describe("/vision command", () => {
	it("keeps /vision and /vision status as read-only status views", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const callingModel = fakeModel({ input: ["text"] });
		const h = createHarness(settingsWith({ model: "haiku" }));
		await h.sessionStart({ model: callingModel, registry });

		await h.commands.vision.handler("", h.ctx({ model: callingModel, registry }));
		expect(h.notifications.at(-1)?.text).toContain("anthropic/claude-haiku-4-5");

		await h.commands.vision.handler("status", h.ctx({ model: callingModel, registry }));
		const text = h.notifications.at(-1)?.text ?? "";
		expect(text).toContain("anthropic/claude-haiku-4-5");
		expect(text).toContain("default think level: off (built-in)");
		expect(text).toContain("active: yes");
	});

	it("writes nothing for /vision config model x and returns settings.json + /reload usage", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const callingModel = fakeModel({ input: ["text"] });
		const h = createHarness(settingsWith({ model: "haiku" }));
		await h.sessionStart({ model: callingModel, registry });

		await h.commands.vision.handler("config model nope", h.ctx({ model: callingModel, registry }));
		const usage = h.notifications.at(-1);
		expect(usage?.level).toBe("warning");
		expect(usage?.text).toContain("settings.json");
		expect(usage?.text).toContain("/reload");
		expect(readdirSync(agentDir)).toEqual([]);

		await h.commands.vision.handler("status", h.ctx({ model: callingModel, registry }));
		const status = h.notifications.at(-1)?.text ?? "";
		expect(status).toContain("anthropic/claude-haiku-4-5");
		expect(status).not.toContain("nope (unresolved)");
	});

	it.each(["config default-think-level high", "config default-reasoning high", "on", "off", "auto"])(
		"rejects the removed write subcommand: /vision %s",
		async (args) => {
			const h = createHarness(settingsWith({ model: "haiku" }));
			await h.sessionStart({ model: fakeModel({ input: ["text"] }) });

			await h.commands.vision.handler(args, h.ctx());
			expect(h.notifications.at(-1)?.level).toBe("warning");
			expect(h.notifications.at(-1)?.text).toContain("settings.json");
			expect(h.notifications.at(-1)?.text).toContain("/reload");
		},
	);

	it("status degrades gracefully when unconfigured or unresolvable", async () => {
		const registry = fakeRegistry([fakeModel()]);
		const h = createHarness();
		await h.sessionStart({ model: fakeModel({ input: ["text"] }), registry });

		await h.commands.vision.handler("status", h.ctx({ registry }));
		const unconfigured = h.notifications.at(-1)?.text ?? "";
		expect(unconfigured).toContain("(unconfigured)");
		expect(unconfigured).toContain("extensionSettings.pi-vision-tools.model");
		expect(unconfigured).toContain("/reload");

		h.setSettings(settingsWith({ model: "nope" }));
		await h.sessionStart({ model: fakeModel({ input: ["text"] }), registry });
		await h.commands.vision.handler("status", h.ctx({ registry }));
		const text = h.notifications.at(-1)?.text ?? "";
		expect(text).toContain("nope (unresolved)");
		expect(text).toContain("Model not found");
	});

	it("guards describe_image with a message that matches the live calling model", async () => {
		const h = createHarness();
		await h.sessionStart({ model: fakeModel({ input: ["text", "image"] }) });
		const tool = h.tools.find((t) => t.name === "describe_image");

		const visionCaller = await tool.execute(
			"call-1",
			{ image_path: "/tmp/does-not-matter.png", prompt: "hi" },
			undefined,
			undefined,
			h.ctx({ model: fakeModel({ input: ["text", "image"] }) }),
		);
		expect(visionCaller.isError).toBe(true);
		expect(visionCaller.content[0].text).toContain("calling model can see images itself");

		const blindCaller = await tool.execute(
			"call-2",
			{ image_path: "/tmp/does-not-matter.png", prompt: "hi" },
			undefined,
			undefined,
			h.ctx({ model: fakeModel({ input: ["text"] }) }),
		);
		expect(blindCaller.isError).toBe(true);
		expect(blindCaller.content[0].text).not.toContain("can see images itself");
		expect(blindCaller.content[0].text).toContain("not active for the current model");
	});
});

describe("describe_image tool schema", () => {
	it("exposes thinkLevel as the parameter name, not reasoning", () => {
		const h = createHarness();
		const tool = h.tools.find((t) => t.name === "describe_image");
		const props = Object.keys(tool.parameters.properties);
		expect(props).toContain("thinkLevel");
		expect(props).not.toContain("reasoning");
	});

	it("keeps the thinkLevel enum in sync with THINK_LEVELS", () => {
		const h = createHarness();
		const tool = h.tools.find((t) => t.name === "describe_image");
		expect(tool.parameters.properties.thinkLevel.enum).toEqual([...THINK_LEVELS]);
	});
});

describe("describe_image think level flow", () => {
	it.each([
		{ configured: undefined, explicit: "high", expected: "high" },
		{ configured: "medium", explicit: undefined, expected: "medium" },
		{ configured: "high", explicit: "low", expected: "low" },
	])("resolves think level (configured=$configured, explicit=$explicit)", async ({ configured, explicit, expected }) => {
		const registry = fakeRegistry([fakeModel()]);
		const callingModel = fakeModel({ input: ["text"] });
		const h = createHarness(
			settingsWith({ model: "haiku", ...(configured ? { defaultThinkLevel: configured } : {}) }),
		);
		await h.sessionStart({ model: callingModel, registry });

		const tool = h.tools.find((t) => t.name === "describe_image");
		const result = await tool.execute(
			"call-1",
			{
				image_path: "does-not-matter.png",
				prompt: "hi",
				compress: false,
				...(explicit ? { thinkLevel: explicit } : {}),
			},
			undefined,
			undefined,
			h.ctx({ registry, model: callingModel }),
		);

		expect(result.isError).not.toBe(true);
		expect(result.details.thinkLevel).toBe(expected);
	});
});
