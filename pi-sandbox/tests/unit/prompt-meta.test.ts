import { describe, it } from "vitest";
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
