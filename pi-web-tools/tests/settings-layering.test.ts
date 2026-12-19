import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface EffectiveSettings {
	extensionSettings?: {
		"pi-web-tools"?: {
			websearch?: {
				provider?: string;
				mergeProbe?: {
					scalar?: string;
					inherited?: string;
					list?: string[];
				};
			};
			webfetch?: { provider?: string };
		};
	};
}

let tempRoot: string;
let cwd: string;
let agentDir: string;

beforeEach(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "pi-web-tools-settings-"));
	cwd = join(tempRoot, "project");
	agentDir = join(tempRoot, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
});

afterEach(async () => {
	await rm(tempRoot, { recursive: true, force: true });
});

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(value, null, 2), "utf8");
}

describe("real SettingsManager global/project layering", () => {
	it("deep-merges nested objects, replaces arrays, and preserves independent sections", async () => {
		await writeJson(join(agentDir, "settings.json"), {
			extensionSettings: {
				"pi-web-tools": {
					websearch: {
						provider: "exa",
						mergeProbe: {
							scalar: "global",
							inherited: "from-global",
							list: ["global-1", "global-2"],
						},
					},
					webfetch: { provider: "deepseek" },
				},
			},
		});
		await writeJson(join(cwd, CONFIG_DIR_NAME, "settings.json"), {
			extensionSettings: {
				"pi-web-tools": {
					websearch: {
						provider: "aliyun",
						mergeProbe: {
							scalar: "project",
							list: ["project-1"],
						},
					},
				},
			},
		});

		const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const settings = manager.getSettings() as unknown as EffectiveSettings;
		const webTools = settings.extensionSettings?.["pi-web-tools"];

		expect(webTools?.websearch?.provider).toBe("aliyun");
		expect(webTools?.webfetch?.provider).toBe("deepseek");
		expect(webTools?.websearch?.mergeProbe).toEqual({
			scalar: "project",
			inherited: "from-global",
			list: ["project-1"],
		});
	});
});
