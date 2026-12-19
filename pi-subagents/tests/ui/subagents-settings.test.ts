import { describe, expect, it } from "vitest";
import { SubagentsSettingsHandler } from "../../src/ui/subagents-settings";
import { makeMenuUI } from "../helpers/ui-stubs";

function makeSettings(overrides: Record<string, unknown> = {}) {
	return {
		maxConcurrent: 4,
		defaultMaxTurns: undefined as number | undefined,
		defaultTimeoutSeconds: undefined as number | undefined,
		graceTurns: 5,
		modelTiers: {} as Record<string, string>,
		...overrides,
	};
}

function makeHandler(settings = makeSettings()) {
	return new SubagentsSettingsHandler(settings);
}

describe("SubagentsSettingsHandler", () => {
	it("notifies a read-only summary and never opens select or input", async () => {
		const handler = makeHandler(
			makeSettings({
				maxConcurrent: 7,
				defaultMaxTurns: 20,
				defaultTimeoutSeconds: 300,
				graceTurns: 3,
				modelTiers: { fast: "deepseek-flash", advanced: "qwen3.8-max" },
			}),
		);
		const ui = makeMenuUI();

		await handler.handle({ ui });

		expect(ui.notify).toHaveBeenCalledOnce();
		expect(ui.select).not.toHaveBeenCalled();
		expect(ui.input).not.toHaveBeenCalled();
		const [message, level] = ui.notify.mock.calls[0];
		expect(level).toBe("info");
		expect(message).toContain("Max concurrency: 7");
		expect(message).toContain("Default max turns: 20");
		expect(message).toContain("Default timeout: 300s");
		expect(message).toContain("Grace turns: 3");
		expect(message).toContain("fast");
		expect(message).toContain("deepseek-flash");
		expect(message).toContain("advanced");
		expect(message).toContain("qwen3.8-max");
		expect(message).toContain("extensionSettings.pi-subagents");
	});

	it("shows unlimited turn/timeout defaults when unset", async () => {
		const handler = makeHandler();
		const ui = makeMenuUI();

		await handler.handle({ ui });

		const message = ui.notify.mock.calls[0][0] as string;
		expect(message).toContain("Default max turns: unlimited");
		expect(message).toContain("Default timeout: unlimited");
		expect(message).toContain("Model tiers: none configured");
	});
});
