import { MODEL_TIERS, type ModelTierMap } from "../config/model-tiers";

/** Narrow settings interface required by the read-only subagents:settings command. */
export interface SubagentsSettingsManager {
	readonly maxConcurrent: number;
	readonly defaultMaxTurns: number | undefined;
	readonly defaultTimeoutSeconds: number | undefined;
	readonly graceTurns: number;
	readonly modelTiers?: ModelTierMap;
}

/** Narrow UI interface — only the ctx.ui method the settings handler calls. */
export interface SubagentsSettingsUI {
	notify(message: string, level: "info" | "warning" | "error"): void;
}

/**
 * Handler for `/subagents:settings`.
 *
 * Shows the effective runtime settings without opening dialogs or writing
 * files. Changes belong in `extensionSettings.pi-subagents` in settings.json.
 */
export class SubagentsSettingsHandler {
	constructor(private readonly settings: SubagentsSettingsManager) {}

	async handle({ ui }: { ui: SubagentsSettingsUI }): Promise<void> {
		const maxTurns = this.settings.defaultMaxTurns == null ? "unlimited" : String(this.settings.defaultMaxTurns);
		const timeout = this.settings.defaultTimeoutSeconds == null ? "unlimited" : `${this.settings.defaultTimeoutSeconds}s`;
		const tiers = MODEL_TIERS.flatMap((tier) => {
			const model = this.settings.modelTiers?.[tier];
			return model ? [`${tier} → ${model}`] : [];
		});

		const lines = [
			"Subagent settings (read-only):",
			`Max concurrency: ${this.settings.maxConcurrent}`,
			`Default max turns: ${maxTurns}`,
			`Default timeout: ${timeout}`,
			`Grace turns: ${this.settings.graceTurns}`,
			`Model tiers: ${tiers.length > 0 ? tiers.join(", ") : "none configured"}`,
			"Edit extensionSettings.pi-subagents in global/project settings.json, then run /reload.",
		];
		ui.notify(lines.join("\n"), "info");
	}
}
