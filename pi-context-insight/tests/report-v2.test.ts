import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildReport } from "../src/report";
import { fakeContext } from "./helpers/ctx";
import {
	assistantEntry,
	resetEntryIds,
	systemEntry,
	tool,
	toolCall,
	toolResultEntry,
	usage,
	userEntry,
} from "./helpers/entries";

function session() {
	resetEntryIds();
	return [
		systemEntry({ sections: { preamble: "base" }, toolsAdded: [tool("read")], timestamp: 1 }),
		userEntry("hi", 2),
		assistantEntry({ content: [{ type: "text", text: "answer" }], usage: usage(100, 10, 0, 0, 0.1), timestamp: 3 }),
	];
}

/** 固定条目时间戳：记录级 `startedAt` 回落值就是它。 */
const ENTRY_TIMESTAMP = "2026-01-01T00:00:05.000Z";

describe("buildReport", () => {
	it("assembles a schema-2 report with steps and items", () => {
		const report = buildReport(fakeContext({ entries: session() }), { mode: "full", lang: "en" });
		expect(report.schema).toBe(2);
		expect(report.steps.length).toBeGreaterThan(0);
		expect(report.items.length).toBeGreaterThan(0);
		expect(report.warnings.every((warning) => typeof warning.key === "string")).toBe(true);
		expect(report.metadata.id).toBe("s1");
		expect(report.family.children).toEqual([]);
	});
	it("drops every body in short mode", () => {
		const report = buildReport(fakeContext({ entries: session() }), { mode: "short", lang: "en" });
		expect(report.bodies).toHaveLength(0);
		expect(report.items.every((item) => item.textIndex === null)).toBe(true);
	});
	it("records a truncation entry when a body exceeds its cap", () => {
		resetEntryIds();
		const entries = [
			userEntry("hi", 1),
			assistantEntry({ content: [toolCall("c1", "read", { path: "a" })], timestamp: 2 }),
			toolResultEntry({ toolCallId: "c1", toolName: "read", content: "x".repeat(9000), timestamp: 3 }),
		];
		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });
		expect(report.truncation.some((entry) => entry.kind === "body")).toBe(true);
	});
	it("stays inside the payload budget for a 300-step fixture", () => {
		resetEntryIds();
		const entries = [systemEntry({ sections: { preamble: "base" }, timestamp: 0 })];
		let t = 1;
		for (let i = 0; i < 300; i++) {
			entries.push(userEntry(`q${i}`, t++));
			entries.push(assistantEntry({ content: [{ type: "text", text: `a${i}` }], timestamp: t++ }));
			entries.push(toolResultEntry({ toolCallId: `c${i}`, toolName: "read", content: "body", timestamp: t++ }));
		}
		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });
		const bytes = Buffer.byteLength(JSON.stringify({ items: report.items, bodies: report.bodies }), "utf8");
		expect(bytes).toBeLessThan(6 * 1024 * 1024);
		expect(report.truncation.some((entry) => entry.kind === "stepDetails")).toBe(false);
	});
	it("warns when the session never recorded a system prompt", () => {
		resetEntryIds();
		const entries = [userEntry("hi", 1), assistantEntry({ content: [{ type: "text", text: "x" }], timestamp: 2 })];
		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });
		expect(report.warnings.map((warning) => warning.key)).toContain("warning.noSystem");
		expect(report.kpis.modelCalls).toBe(1);
	});

	it("skips malformed subagent records instead of reporting on half-valid data", () => {
		resetEntryIds();
		let seq = 0;
		const customEntry = (data: unknown): SessionEntry =>
			({
				type: "custom",
				id: `r${++seq}`,
				parentId: null,
				timestamp: ENTRY_TIMESTAMP,
				customType: "subagents:record",
				data,
			}) as SessionEntry;
		const entries = [
			...session(),
			// 缺 id / 空白 id：无法作为家族键
			customEntry({ status: "completed", startedAt: 1, outputFile: "/tasks/no-id.jsonl" }),
			customEntry({ id: "  ", status: "completed", startedAt: 1, outputFile: "/tasks/blank-id.jsonl" }),
			// 缺 status / 空白 status / 非对象载荷
			customEntry({ id: "no-status", startedAt: 1, outputFile: "/tasks/no-status.jsonl" }),
			customEntry({ id: "blank-status", status: "\n", outputFile: "/tasks/blank-status.jsonl" }),
			customEntry(null),
			customEntry([{ id: "array-payload", status: "completed" }]),
			// 正对照：合法记录仍要被收下。目录不是会话文件，在所有平台上打开都会失败；
			// 不依赖 `/tasks` 在 POSIX 不可写、在 Windows 可写并触发新建空会话的权限差异。
			customEntry({ id: "ok", status: "completed", startedAt: 1, outputFile: tmpdir() }),
		];

		const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });

		const broken = report.warnings.filter((warning) => warning.key === "warning.brokenChild");
		expect(broken.map((warning) => warning.params)).toEqual([{ id: "ok" }]);
		expect(report.family.members).toEqual([]);
	});

	it("applies the documented record defaults when optional fields are malformed", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-insight-record-defaults-"));
		try {
			const child = SessionManager.create(root, join(root, "sessions"), { parentSession: "s1" });
			child.appendMessage({ role: "user", content: "child task", timestamp: 1 });
			const childFile = child.getSessionFile();
			expect(childFile).toBeTruthy();

			resetEntryIds();
			const entries: SessionEntry[] = [
				...session(),
				{
					type: "custom",
					id: "r1",
					parentId: null,
					timestamp: ENTRY_TIMESTAMP,
					customType: "subagents:record",
					data: {
						id: "a1",
						status: "completed",
						// 非字符串／非数字的畸形值：读方用文档化默认值或直接丢弃，而不是把坏值带进报告；
						// 「是 number」的 `NaN` 按既有 typeof === "number" 规则保留（见共享测试）
						type: 42,
						description: null,
						startedAt: "1000",
						toolUses: "7",
						modelName: 42,
						lifetimeUsage: { input: 1, output: 2, cacheWrite: Number.NaN },
						outputFile: childFile,
					},
				} as SessionEntry,
			];

			const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });

			expect(report.family.members.map((member) => member.record)).toEqual([
				{
					id: "a1",
					type: "unknown",
					description: "a1",
					status: "completed",
					startedAt: Date.parse(ENTRY_TIMESTAMP),
					outputFile: childFile,
				},
			]);
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	it("keeps a numeric startedAt from a record verbatim (typeof === number)", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-insight-record-nan-"));
		try {
			const child = SessionManager.create(root, join(root, "sessions"), { parentSession: "s1" });
			child.appendMessage({ role: "user", content: "child task", timestamp: 1 });
			const childFile = child.getSessionFile();

			resetEntryIds();
			const entries: SessionEntry[] = [
				...session(),
				{
					type: "custom",
					id: "r1",
					parentId: null,
					timestamp: ENTRY_TIMESTAMP,
					customType: "subagents:record",
					data: { id: "a1", status: "completed", startedAt: Number.NaN, outputFile: childFile },
				} as SessionEntry,
			];

			const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });

			// 数字就是数字：带 NaN 的记录不在读方被“修正”，与写入方的 typeof 契约一致
			expect(Number.isNaN(report.family.members[0]?.record?.startedAt)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	it("keeps empty and whitespace-only record type/description instead of rewriting them", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-insight-record-blank-strings-"));
		try {
			const child = SessionManager.create(root, join(root, "sessions"), { parentSession: "s1" });
			child.appendMessage({ role: "user", content: "child task", timestamp: 1 });
			const childFile = child.getSessionFile();
			const otherChild = SessionManager.create(root, join(root, "sessions"), { parentSession: "s1" });
			otherChild.appendMessage({ role: "user", content: "child task", timestamp: 1 });
			const otherChildFile = otherChild.getSessionFile();

			resetEntryIds();
			const record = (id: string, type: string, description: string, outputFile: string): SessionEntry =>
				({
					type: "custom",
					id: `r-${id}`,
					parentId: null,
					timestamp: ENTRY_TIMESTAMP,
					customType: "subagents:record",
					data: { id, type, description, status: "completed", startedAt: 1, outputFile },
				}) as SessionEntry;

			const entries: SessionEntry[] = [
				...session(),
				record("empty", "", "", childFile),
				record("blank", "  ", " \t\n ", otherChildFile),
			];

			const report = buildReport(fakeContext({ entries }), { mode: "full", lang: "en" });

			// 旧读取逻辑只做 `typeof === "string"`：空串、空白串都是记录里的值，读方不得改写
			expect(report.family.members.map((member) => [member.record?.type, member.record?.description])).toEqual([
				["", ""],
				["  ", " \t\n "],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		}
	});
});
