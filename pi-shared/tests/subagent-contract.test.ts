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
	])("rejects %s", (_name, payload) => {
		expect(parseChildSessionCreatedEvent(payload)).toBeUndefined();
	});

	it.each([
		["a non-string parent session id", 42],
		["a blank parent session id", " "],
		["a null parent session id", null],
		["an empty parent session id", ""],
	])("treats %s as an absent parent instead of rejecting the event", (_name, parentSessionId) => {
		// 缺父会话是 fail-closed 路由的既有前提：父 id 坏不该把可用的子会话 id 一起丢掉。
		expect(parseChildSessionCreatedEvent({ sessionId: "child-1", parentSessionId })).toEqual({
			sessionId: "child-1",
		});
	});

	it("keeps non-blank session and parent ids verbatim", () => {
		expect(parseChildSessionCreatedEvent({ sessionId: " child-1 ", parentSessionId: " parent-1 " })).toEqual({
			sessionId: " child-1 ",
			parentSessionId: " parent-1 ",
		});
	});
});

describe("parseChildDisposedEvent", () => {
	it("accepts a payload with a session id", () => {
		expect(parseChildDisposedEvent({ sessionId: "child-1" })).toEqual({ sessionId: "child-1" });
	});

	it("ignores unknown fields", () => {
		expect(parseChildDisposedEvent({ sessionId: "child-1", reason: "dispose" })).toEqual({ sessionId: "child-1" });
	});

	it("keeps a non-blank session id verbatim", () => {
		expect(parseChildDisposedEvent({ sessionId: " child-1 " })).toEqual({ sessionId: " child-1 " });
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

	it("falls back to the caller's timestamp only when startedAt is not a number", () => {
		for (const startedAt of [undefined, null, "1000", { at: 1000 }]) {
			expect(parseSubagentRecordData({ id: "a", status: "completed", startedAt }, 123)?.startedAt).toBe(123);
		}
	});

	it("keeps a numeric startedAt verbatim, including NaN and Infinity (typeof === \"number\")", () => {
		for (const startedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 1000]) {
			expect(parseSubagentRecordData({ id: "a", status: "completed", startedAt }, 123)?.startedAt).toBe(startedAt);
		}
	});

	it("uses the caller's fallback verbatim without second-guessing it", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, Number.NaN)?.startedAt).toBeNaN();
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, 0)?.startedAt).toBe(0);
	});

	it("keeps numeric optional fields and drops only non-numbers", () => {
		expect(
			parseSubagentRecordData(
				{
					id: "a",
					status: "completed",
					completedAt: Number.NaN,
					toolUses: 7,
					lifetimeCost: Number.POSITIVE_INFINITY,
				},
				1,
			),
		).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
			completedAt: Number.NaN,
			toolUses: 7,
			lifetimeCost: Number.POSITIVE_INFINITY,
		});
	});

	it("drops optional numeric fields that are not numbers", () => {
		const parsed = parseSubagentRecordData(
			{
				id: "a",
				status: "completed",
				completedAt: "2000",
				toolUses: "7",
				lifetimeCost: null,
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

	it("preserves non-blank id and status verbatim and rejects whitespace-only values", () => {
		expect(parseSubagentRecordData({ id: " a ", status: " completed " }, 1)).toEqual({
			id: " a ",
			type: "unknown",
			description: " a ",
			status: " completed ",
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

	it("defaults type and description only when they are absent or not strings", () => {
		expect(parseSubagentRecordData({ id: "a", status: "completed" }, 1)).toEqual({
			id: "a",
			type: "unknown",
			description: "a",
			status: "completed",
			startedAt: 1,
		});
		for (const type of [42, null, {}, []]) {
			expect(parseSubagentRecordData({ id: "a", status: "completed", type }, 1)?.type).toBe("unknown");
		}
		for (const description of [42, null, {}, []]) {
			expect(parseSubagentRecordData({ id: "a", status: "completed", description }, 1)?.description).toBe("a");
		}
	});

	it.each([
		["an empty type", ""],
		["a whitespace-only type", " \n\t "],
	])("keeps %s verbatim instead of applying the default", (_name, value) => {
		// 被共享的旧读取逻辑对 type/description 只做 `typeof === "string"`：空串也是值。
		expect(parseSubagentRecordData({ id: "a", status: "completed", type: value }, 1)?.type).toBe(value);
	});

	it.each([
		["an empty description", ""],
		["a whitespace-only description", "  \n "],
	])("keeps %s verbatim instead of the record id", (_name, value) => {
		expect(parseSubagentRecordData({ id: "a", status: "completed", description: value }, 1)?.description).toBe(value);
	});

	it("keeps empty and whitespace-only type/description on an otherwise complete record", () => {
		expect(
			parseSubagentRecordData(
				{
					id: "a1",
					type: "",
					description: " \t ",
					status: "completed",
					startedAt: 1000,
					outputFile: "/tasks/a1.jsonl",
				},
				1,
			),
		).toEqual({
			id: "a1",
			type: "",
			description: " \t ",
			status: "completed",
			startedAt: 1000,
			outputFile: "/tasks/a1.jsonl",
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
