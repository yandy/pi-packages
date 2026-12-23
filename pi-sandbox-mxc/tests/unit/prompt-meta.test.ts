import {
	createBashToolDefinition,
	createEditToolDefinition,
	createPowerShellToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { assertPromptHygiene } from "../../../scripts/prompt-hygiene";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import { hostFor } from "../../src/host";
import { createPermissionState } from "../../src/permission";
import {
	BASH_TEMP_GUIDELINE,
	createSandboxTools,
	ENV_REDIRECT_GUIDELINE,
	ESCALATION_GUIDELINE,
	POWERSHELL_TEMP_GUIDELINE,
	SHARED_SANDBOX_GUIDELINES,
	TEMP_GUIDELINE,
} from "../../src/tools";

const cwd = process.cwd();
const sessionTemp = { path: () => "/unused", ensure: () => "/unused", dispose: () => {} };

function baseDeps() {
	return {
		cwd,
		getConfig: () => DEFAULT_SANDBOX_CONFIG,
		permission: createPermissionState(),
		sessionTemp,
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

	it("attaches exactly one shell-appropriate temp guideline and keeps shared guidelines unique", () => {
		const linux = createSandboxTools({ ...baseDeps(), host: hostFor("linux") });
		const windows = createSandboxTools({ ...baseDeps(), host: hostFor("win32") });
		const tempGuidelines = [BASH_TEMP_GUIDELINE, POWERSHELL_TEMP_GUIDELINE, TEMP_GUIDELINE];
		for (const [tool, expected] of [
			[linux.bash, BASH_TEMP_GUIDELINE],
			[windows.bash, BASH_TEMP_GUIDELINE],
			[linux.write, TEMP_GUIDELINE],
			[linux.edit, TEMP_GUIDELINE],
			[windows.write, TEMP_GUIDELINE],
			[windows.edit, TEMP_GUIDELINE],
			[windows.powershell!, POWERSHELL_TEMP_GUIDELINE],
		] as const) {
			const guidelines = tool.promptGuidelines ?? [];
			expect(guidelines.filter((guideline) => tempGuidelines.includes(guideline))).toEqual([expected]);
			for (const guideline of [ENV_REDIRECT_GUIDELINE, ESCALATION_GUIDELINE]) {
				expect(guidelines.filter((candidate) => candidate === guideline)).toHaveLength(1);
			}
		}

		expect(BASH_TEMP_GUIDELINE).toContain("$TMPDIR");
		expect(BASH_TEMP_GUIDELINE).toContain("mktemp");
		expect(BASH_TEMP_GUIDELINE).toContain("$TMPDIR/");
		expect(BASH_TEMP_GUIDELINE).toMatch(/stable across calls/u);
		expect(BASH_TEMP_GUIDELINE).toContain("/tmp");
		expect(BASH_TEMP_GUIDELINE).toMatch(/not escalation|do not escalate/u);
		for (const guideline of [BASH_TEMP_GUIDELINE, TEMP_GUIDELINE]) {
			expect(guideline).toMatch(/not granted by default/u);
			expect(guideline).toMatch(/read-only has no ordinary write roots/u);
			expect(guideline).toMatch(/workspace-write may allow an explicitly granted extra\/policy path/u);
		}
		expect(TEMP_GUIDELINE).toContain("temp:");
		expect(TEMP_GUIDELINE).toMatch(/stable across calls/u);
		expect(TEMP_GUIDELINE).toContain(
			"Write/edit path arguments do not expand `$TMPDIR` / `$env:TMPDIR`",
		);
		expect(TEMP_GUIDELINE).toContain("literal `temp:` path from `/permission`");

		expect(POWERSHELL_TEMP_GUIDELINE).toContain("$env:TMPDIR");
		expect(POWERSHELL_TEMP_GUIDELINE).toMatch(/workspace-write/u);
		expect(POWERSHELL_TEMP_GUIDELINE).toMatch(/current call/u);
		expect(POWERSHELL_TEMP_GUIDELINE).toContain("$env:TEMP");
		expect(POWERSHELL_TEMP_GUIDELINE).toContain("$env:TMP");
		expect(POWERSHELL_TEMP_GUIDELINE).toMatch(/not guaranteed to be stable across calls/u);
		expect(POWERSHELL_TEMP_GUIDELINE).toMatch(/do not hard-code the original host temp/iu);

		expect(SHARED_SANDBOX_GUIDELINES).toEqual([ENV_REDIRECT_GUIDELINE, ESCALATION_GUIDELINE]);
	});

	it("keeps exactly one PowerShell temp guideline and shared guidelines on the fail-closed tool when the host builder throws", () => {
		const throwingBuilder = vi.fn(() => {
			throw new Error("host PowerShell metadata unavailable");
		});
		const tools = createSandboxTools({
			...baseDeps(),
			host: hostFor("win32"),
			_hostCreatePowerShellToolDefinition: throwingBuilder,
		});
		const powershell = tools.powershell!;
		expect(powershell.name).toBe("powershell");
		const guidelines = powershell.promptGuidelines ?? [];
		expect(guidelines.filter((guideline) => guideline === POWERSHELL_TEMP_GUIDELINE)).toHaveLength(1);
		expect(guidelines.filter((guideline) => guideline === TEMP_GUIDELINE)).toHaveLength(0);
		for (const guideline of SHARED_SANDBOX_GUIDELINES) {
			expect(guidelines.filter((candidate) => candidate === guideline)).toHaveLength(1);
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
			// Measured at 6604 chars for the four Windows overrides; rounded up to 6700.
			budget: 6700,
			tools: [tools.bash, tools.write, tools.edit, tools.powershell!],
			authored: [],
		});
	});
});
