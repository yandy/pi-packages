import {
	createBashToolDefinition,
	createEditToolDefinition,
	createPowerShellToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { assertPromptHygiene } from "../../../scripts/prompt-hygiene";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import { hostFor } from "../../src/host";
import { createPermissionState } from "../../src/permission";
import { createSandboxTools, ENV_REDIRECT_GUIDELINE, SHARED_SANDBOX_GUIDELINES } from "../../src/tools";

const cwd = process.cwd();
const sessionTemp = { path: () => "/unused", ensure: () => "/unused", dispose: () => {} };

function baseDeps() {
	return {
		cwd,
		getConfig: () => DEFAULT_SANDBOX_CONFIG,
		permission: createPermissionState(),
		sessionTemp,
		_toolStorageRoots: [],
	};
}

describe("prompt metadata and measured hygiene budget", () => {
	it("preserves every built-in snippet/guideline and shares one exact sandbox guideline tuple", () => {
		const linux = createSandboxTools({ ...baseDeps(), host: hostFor("linux") });
		for (const [tool, base] of [
			[linux.bash, createBashToolDefinition(cwd)],
			[linux.write, createWriteToolDefinition(cwd)],
			[linux.edit, createEditToolDefinition(cwd)],
		] as const) {
			expect(tool.promptSnippet).toBe(base.promptSnippet);
			expect(tool.promptGuidelines?.slice(0, base.promptGuidelines?.length ?? 0)).toEqual(base.promptGuidelines ?? []);
			for (const guideline of SHARED_SANDBOX_GUIDELINES) {
				expect(tool.promptGuidelines?.filter((candidate) => candidate === guideline)).toHaveLength(1);
			}
		}

		const windows = createSandboxTools({ ...baseDeps(), host: hostFor("win32") });
		const basePowerShell = createPowerShellToolDefinition(cwd);
		expect(windows.powershell?.promptSnippet).toBe(basePowerShell.promptSnippet);
		expect(windows.powershell?.promptGuidelines?.slice(0, basePowerShell.promptGuidelines?.length ?? 0)).toEqual(
			basePowerShell.promptGuidelines ?? [],
		);
		for (const guideline of SHARED_SANDBOX_GUIDELINES) {
			expect(windows.powershell?.promptGuidelines?.filter((candidate) => candidate === guideline)).toHaveLength(1);
		}
	});

	it("documents escalation fields on the parameters instead of repeating a note in every description", () => {
		const tools = createSandboxTools({ ...baseDeps(), host: hostFor("win32") });
		for (const tool of [tools.bash, tools.write, tools.edit, tools.powershell!]) {
			expect(tool.description).not.toContain("Sandbox: omit escalation");
			const properties = (tool.parameters as { properties?: Record<string, { description?: string }> }).properties;
			expect(properties?.sandbox_permissions?.description).toMatch(/one-shot/i);
			expect(properties?.justification?.description).toContain("approval prompt");
		}
	});

	it("keeps the relocation guideline concise and leaves escalation mechanics to the shared guideline", () => {
		expect(ENV_REDIRECT_GUIDELINE.length).toBeLessThanOrEqual(300);
		expect(ENV_REDIRECT_GUIDELINE).not.toContain("sandbox_permissions");
		expect(ENV_REDIRECT_GUIDELINE).toContain("escalate rather than relocating");
	});

	it("stays within the measured Windows four-tool prompt budget", () => {
		const tools = createSandboxTools({ ...baseDeps(), host: hostFor("win32") });
		assertPromptHygiene({
			pkg: "pi-sandbox-mxc",
			// Measured at 5523 chars for the four Windows overrides; rounded up to 5600.
			budget: 5600,
			tools: [tools.bash, tools.write, tools.edit, tools.powershell!],
			authored: [],
		});
	});
});
