import { describe, expect, it } from "vitest";
import {
	parseChildDisposedEvent,
	parseChildSessionCreatedEvent,
	parseSubagentRecordData,
	SUBAGENT_CHILD_COMPLETED,
	SUBAGENT_CHILD_DISPOSED,
	SUBAGENT_CHILD_SESSION_CREATED,
	SUBAGENT_CHILD_SPAWNING,
	SUBAGENT_RECORD_CUSTOM_TYPE,
} from "../src/subagent-contract.js";

describe("child lifecycle channel names", () => {
	/**
	 * 生产者与消费者都 import 同一组常量：谁都不该靠手抄字面值来对齐。
	 * 这里钉死对外公布的通道名，任何漂移都必须先改这条断言。
	 */
	it("pins the published bus topics", () => {
		expect(SUBAGENT_CHILD_SPAWNING).toBe("subagents:child:spawning");
		expect(SUBAGENT_CHILD_SESSION_CREATED).toBe("subagents:child:session-created");
		expect(SUBAGENT_CHILD_COMPLETED).toBe("subagents:child:completed");
		expect(SUBAGENT_CHILD_DISPOSED).toBe("subagents:child:disposed");
	});
});

describe("SUBAGENT_RECORD_CUSTOM_TYPE", () => {
	/** 写入方（observer）与读取方（recovery / report）共用同一个 customType。 */
	it("pins the published session entry customType", () => {
		expect(SUBAGENT_RECORD_CUSTOM_TYPE).toBe("subagents:record");
	});
});

describe("parseChildSessionCreatedEvent", () => {
	it("accepts a payload with a parent session id", () => {
		expect(parseChildSessionCreatedEvent({ sessionId: "child-1", parentSessionId: "parent-1" })).toEqual({
			sessionId: "child-1",
			parentSessionId: "parent-1",
		});
	});

	it("accepts a payload without a parent session id", () => {
		const event = parseChildSessionCreatedEvent({ sessionId: "child-1" });
		expect(event).toEqual({ sessionId: "child-1" });
		expect(event !== undefined && "parentSessionId" in event).toBe(false);
	});

	it("accepts an explicit undefined parent session id without inventing a key", () => {
		expect(parseChildSessionCreatedEvent({ sessionId: "child-1", parentSessionId: undefined })).toEqual({
			sessionId: "child-1",
		});
	});

	it("ignores unknown fields", () => {
		expect(parseChildSessionCreatedEvent({ sessionId: "child-1", agentName: "Explore", cwd: "/repo" })).toEqual({
			sessionId: "child-1",
		});
	});

	it.each([
		["null", null],
		["undefined", undefined],
		["an array", [{ sessionId: "child-1" }]],
		["a primitive", "subagents:child:session-created"],
		["a missing session id", { parentSessionId: "parent-1" }],
		["a non-string session id", { sessionId: 42 }],
		["a blank session id", { sessionId: "  \n" }],
		["a non-string parent session id", { sessionId: "child-1", parentSessionId: 42 }],
		["a blank parent session id", { sessionId: "child-1", parentSessionId: " " }],
		["a null parent session id", { sessionId: "child-1", parentSessionId: null }],
	])("rejects %s", (_name, payload) => {
		expect(parseChildSessionCreatedEvent(payload)).toBeUndefined();
	});
});

describe("parseChildDisposedEvent", () => {
	it("accepts a payload with a session id", () => {
		expect(parseChildDisposedEvent({ sessionId: "child-1" })).toEqual({ sessionId: "child-1" });
	});

	it("ignores unknown fields", () => {
		expect(parseChildDisposedEvent({ sessionId: "child-1", reason: "dispose" })).toEqual({ sessionId: "child-1" });
	});

	it.each([
		["null", null],
		["undefined", undefined],
		["an array", ["child-1"]],
		["a primitive", 42],
		["a missing session id", {}],
		["a non-string session id", { sessionId: 42 }],
		["a blank session id", { sessionId: "\t " }],
	])("rejects %s", (_name, payload) => {
		expect(parseChildDisposedEvent(payload)).toBeUndefined();
	});
});

describe("parseSubagentRecordData", () => {
	it("fills the documented defaults for a minimal record", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, 123)).toMatchObject({
			id: "a",
			status: "completed",
			type: "unknown",
			description: "a",
			startedAt: 123,
		});
	});

	it("normalizes a minimal record to exactly the documented field set", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, 123)).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 123,
		});
	});

	it("keeps every optional field of a complete record", () => {
		expect(
			parseSubagentRecordData(
				{
					id: "a1",
					type: "general-purpose",
					description: "Investigate the bug",
					status: "completed",
					result: "found it",
					error: "none",
					startedAt: 1000,
					completedAt: 4000,
					toolUses: 7,
					modelName: "haiku",
					thinking: "high",
					outputFile: "/tasks/a1.jsonl",
					lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
					lifetimeCost: 0.1234,
				},
				999,
			),
		).toEqual({
			id: "a1",
			type: "general-purpose",
			description: "Investigate the bug",
			status: "completed",
			result: "found it",
			error: "none",
			startedAt: 1000,
			completedAt: 4000,
			toolUses: 7,
			modelName: "haiku",
			thinking: "high",
			outputFile: "/tasks/a1.jsonl",
			lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
			lifetimeCost: 0.1234,
		});
	});

	it("keeps an empty result verbatim instead of dropping the field", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed", result: "" }, 1)).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
			result: "",
		});
	});

	it("drops unknown fields, including extras nested in lifetimeUsage", () => {
		const parsed = parseSubagentRecordData(
			{
				id: "a",
				status: "completed",
				sessionId: "must-not-leak",
				nested: { deep: true },
				lifetimeUsage: { input: 1, output: 2, cacheWrite: 3, cost: { total: 9 }, cacheRead: 4 },
			},
			1,
		);

		expect(parsed).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
			lifetimeUsage: { input: 1, output: 2, cacheWrite: 3 },
		});
	});

	it("falls back to the caller's timestamp when startedAt is missing or not a finite number", () => {
		for (const startedAt of [undefined, null, "1000", Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(parseSubagentRecordData({ id: "a", status: "completed", startedAt }, 123)?.startedAt).toBe(123);
		}
	});

	it("uses 0 when the caller's fallback is not a finite number", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, Number.NaN)?.startedAt).toBe(0);
	});

	it("drops optional numeric fields that are not finite numbers", () => {
		const parsed = parseSubagentRecordData(
			{
				id: "a",
				status: "completed",
				completedAt: Number.NaN,
				toolUses: "7",
				lifetimeCost: Number.POSITIVE_INFINITY,
			},
			1,
		);

		expect(parsed).toEqual({ id: "a", type: "unknown", description: "a", status: "completed", startedAt: 1 });
	});

	it.each([
		["a non-object lifetimeUsage", "500"],
		["a null lifetimeUsage", null],
		["an array lifetimeUsage", [500, 500, 0]],
		["a partial lifetimeUsage", { input: 500, output: 500 }],
		["a non-finite lifetimeUsage component", { input: 500, output: 500, cacheWrite: Number.NaN }],
		["a string lifetimeUsage component", { input: "500", output: 500, cacheWrite: 0 }],
	])("drops %s without dropping the record", (_name, lifetimeUsage) => {
		const parsed = parseSubagentRecordData({ id: "a", status: "completed", lifetimeUsage }, 1);
		expect(parsed).toEqual({ id: "a", type: "unknown", description: "a", status: "completed", startedAt: 1 });
	});

	it("trims id and status and rejects them when blank", () => {
		expect(parseSubagentRecordData({ id: " a ", status: " completed " }, 1)).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
		});
		for (const payload of [
			{ status: "completed" },
			{ id: "", status: "completed" },
			{ id: " \n", status: "completed" },
			{ id: 42, status: "completed" },
			{ id: "a" },
			{ id: "a", status: "  " },
			{ id: "a", status: 7 },
		]) {
			expect(parseSubagentRecordData(payload, 1)).toBeUndefined();
		}
	});

	it("falls back for blank or non-string optional descriptors", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed", type: " ", description: 42 }, 1)).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
		});
	});

	it("drops optional string fields that are not strings", () => {
		expect(
			parseSubagentRecordData(
				{ id: "a", status: "completed", result: 1, error: null, modelName: {}, thinking: [], outputFile: 7 },
				1,
			),
		).toEqual({ id: "a", type: "unknown", description: "a", status: "completed", startedAt: 1 });
	});

	it.each([
		["null", null],
		["undefined", undefined],
		["an array", [{ id: "a", status: "completed" }]],
		["a primitive", "subagents:record"],
	])("rejects %s", (_name, payload) => {
		expect(parseSubagentRecordData(payload, 1)).toBeUndefined();
	});
});
