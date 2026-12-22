import { describe, expect, it } from "vitest";
import { createSandboxTools, type SandboxToolDeps } from "../../src/tools";
import { assertPromptHygiene } from "../../../scripts/prompt-hygiene";
import { hostFor } from "../../src/host";

function deps(): SandboxToolDeps {
	return {
		cwd: "/tmp",
		permission: { override: undefined } as never,
		host: hostFor("linux"),
		_toolStorageRoots: [],
		// 只装配不执行：注入一个不触碰文件系统的 SessionTemp。
		sessionTemp: { path: () => "/unused", ensure: () => "/unused", dispose: () => {} },
	};
}

describe("prompt hygiene", () => {
	it("documents escalation fields on the parameters instead of repeating a note in every description", () => {
		const tools = createSandboxTools(deps());
		for (const tool of [tools.bash, tools.write, tools.edit]) {
			expect(tool.description).not.toContain("Sandbox: omit escalation");
			const properties = (tool.parameters as { properties?: Record<string, { description?: string }> }).properties;
			expect(properties?.sandbox_permissions?.description).toMatch(/one-shot/i);
			expect(properties?.justification?.description).toContain("approval prompt");
		}
	});

	it("keeps the relocation guideline concise and leaves escalation mechanics to the shared guideline", () => {
		const { bash } = createSandboxTools(deps());
		const guideline = bash.promptGuidelines?.find((entry) => entry.includes("UV_CACHE_DIR") || entry.includes("uv sync"));
		expect(guideline).toBeDefined();
		if (guideline === undefined) throw new Error("unreachable");
		expect(guideline.length).toBeLessThanOrEqual(300);
		expect(guideline).not.toContain("sandbox_permissions");
		expect(guideline).toContain("escalate rather than relocating");
	});

	it("bash/write/edit 的三通道文案符合约定且不超预算（含继承的内置 snippet/guideline）", () => {
		const { bash, write, edit } = createSandboxTools(deps());
		assertPromptHygiene({
			pkg: "pi-sandbox",
			budget: 5200,
			tools: [bash, write, edit],
			// 内置 snippet/guideline 是 pi 写的，不参与本仓措辞检查；两条沙箱规则仍按长度闸。
			// 当前实测值不写进注释：真正预算由 assertPromptHygiene 动态计算，超限时失败信息自带实测与上限。
			authored: [],
		});
	});
});
