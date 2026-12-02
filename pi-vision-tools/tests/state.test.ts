import type { Model } from "@earendil-works/pi-ai";
import { formatModelRef } from "@yandy0725/pi-shared/model";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callingModelHasVision, footerLabel } from "../src/state.js";

// Pass-through spy: the footer expectations below still run through the real helper.
vi.mock("@yandy0725/pi-shared/model", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@yandy0725/pi-shared/model")>();
	return { ...actual, formatModelRef: vi.fn(actual.formatModelRef) };
});

const fakeModel = (id: string, provider: string) =>
	({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://x",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 1000,
	}) as Model<any>;

describe("footerLabel", () => {
	beforeEach(() => {
		vi.mocked(formatModelRef).mockClear();
	});

	it("hides the indicator when the tool is inactive", () => {
		expect(footerLabel(false, { ok: true, model: fakeModel("gpt-4o", "openai") })).toBeUndefined();
	});

	it("hides the indicator when the model cannot be resolved", () => {
		expect(footerLabel(true, { ok: false, error: "Model not found: nope" })).toBeUndefined();
		expect(formatModelRef).not.toHaveBeenCalled();
	});

	it("shows the resolved provider/id, not the configured fuzzy name", () => {
		expect(footerLabel(true, { ok: true, model: fakeModel("claude-haiku-4-5", "anthropic") })).toBe(
			"👁 anthropic/claude-haiku-4-5",
		);
	});

	it("builds the footer reference through the shared formatModelRef", () => {
		expect(footerLabel(true, { ok: true, model: fakeModel("gpt-4o", "openai") })).toBe("👁 openai/gpt-4o");
		expect(formatModelRef).toHaveBeenCalledWith({ provider: "openai", id: "gpt-4o" });
	});
});

describe("callingModelHasVision", () => {
	it("is true when the model accepts image input", () => {
		expect(callingModelHasVision(fakeModel("gpt-4o", "openai"))).toBe(true);
	});

	it("is false for text-only models", () => {
		const textOnly = { ...fakeModel("deepseek", "deepseek"), input: ["text"] } as Model<any>;
		expect(callingModelHasVision(textOnly)).toBe(false);
	});

	it("is false when no model is selected", () => {
		expect(callingModelHasVision(undefined)).toBe(false);
	});
});
