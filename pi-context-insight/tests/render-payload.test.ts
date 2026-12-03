import { describe, expect, it } from "vitest";
import { payloadOf } from "../src/render/payload";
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

function report() {
	resetEntryIds();
	const entries = [
		systemEntry({ sections: { preamble: "base" }, toolsAdded: [tool("read")], timestamp: 0 }),
		userEntry("hi", 1),
		assistantEntry({ content: [toolCall("c1", "read", { path: "a" })], usage: usage(100, 10, 0, 0, 0.1), timestamp: 2 }),
		toolResultEntry({ toolCallId: "c1", toolName: "read", content: "body", timestamp: 3 }),
	];
	const toolInfos = [
		{
			name: "read",
			description: "",
			parameters: {},
			exposure: "default",
			sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "package" },
		},
	];
	return buildReport(fakeContext({ entries }, { getAllTools: () => toolInfos }), { mode: "full", lang: "en" });
}

describe("payloadOf additions", () => {
	it("carries the tool table a client-rendered row looks up", () => {
		const payload = payloadOf(report());
		expect(payload.tools[0]).toMatchObject({ name: "read", source: "builtin" });
	});
	it("carries the fields a client-rendered browser row needs", () => {
		const payload = payloadOf(report());
		const row = payload.items.find((item) => item.cat === "toolResults");
		expect(typeof row?.at).toBe("string");
		expect(row?.call).toBe("c1");
	});
	it("carries the speed and cache series of every step", () => {
		resetEntryIds();
		const entries = [
			assistantEntry({ content: [], usage: usage(1000, 300, 0, 1000, 1), durationMs: 1000, timestamp: 10_000 }),
			assistantEntry({ content: [], usage: usage(400, 500, 2000, 0, 2), durationMs: 1000, timestamp: 20_000 }),
			assistantEntry({ content: [], usage: usage(1600, 700, 800, 0, 1.6), durationMs: 1000, timestamp: 30_000 }),
			assistantEntry({ content: [], durationMs: 1000, timestamp: 40_000 }),
		];
		const payload = payloadOf(buildReport(fakeContext({ entries }), { mode: "full", lang: "en" }));
		expect(payload.steps[2]).toMatchObject({ out: 700, sp: 1, tps: 700, re: 800, ru: 2400 });
		expect(payload.steps[2]?.ret).toBeCloseTo(1 / 3, 10);
		expect(payload.steps[3]).toMatchObject({ out: 0, sp: 0, tps: null, ret: null, re: 0, ru: 0 });
		expect(payload.schema).toBe(2);
	});
	it("keeps raw bodies out of a short-mode payload", () => {
		resetEntryIds();
		const entries = [
			systemEntry({ sections: { preamble: "base" }, timestamp: 0 }),
			userEntry("hi", 1),
			assistantEntry({ content: [{ type: "text", text: "secret-sentinel" }], usage: usage(100, 10, 0, 0, 0.1), timestamp: 2 }),
		];
		const payload = payloadOf(buildReport(fakeContext({ entries }), { mode: "short", lang: "en" }));
		expect(payload.bodies).toEqual([]);
		expect(JSON.stringify(payload)).not.toContain("secret-sentinel");
	});
});
