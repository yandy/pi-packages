import { contentText } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMessage } from "../../src/types";
import { describeActivity } from "../../src/ui/display";

// Pass-through spy: the activity expectations below still run through the real helper.
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	return { ...actual, contentText: vi.fn(actual.contentText) };
});

const noTools = new Map<string, string>();

function assistant(content: unknown[]): SessionMessage {
	return { role: "assistant", content } as unknown as SessionMessage;
}

describe("describeActivity", () => {
	beforeEach(() => {
		vi.mocked(contentText).mockClear();
	});

	it("truncates the host contentText result of the in-flight message", () => {
		const content = [{ type: "text", text: "local extraction" }];
		const spy = vi.mocked(contentText);
		spy.mockImplementationOnce(() => "<host-content-text>");
		expect(describeActivity(noTools, assistant(content))).toBe("<host-content-text>");
		expect(spy).toHaveBeenCalledWith(content);
	});

	it("describes running tools ahead of text", () => {
		const tools = new Map([["k", "bash"]]);
		expect(describeActivity(tools, assistant([{ type: "text", text: "ignored" }]))).toBe("running command…");
	});

	it("uses the first non-empty line of the message text", () => {
		expect(describeActivity(noTools, assistant([{ type: "text", text: "\n\n  first line  \nsecond" }]))).toBe(
			"first line",
		);
	});

	it("treats text runs separated by a tool call as separate lines", () => {
		expect(
			describeActivity(
				noTools,
				assistant([
					{ type: "text", text: "First." },
					{ type: "toolCall", id: "t", name: "read", arguments: {} },
					{ type: "text", text: "Second." },
				]),
			),
		).toBe("First.");
	});

	it("truncates a long first line at 60 characters", () => {
		const long = "x".repeat(80);
		const out = describeActivity(noTools, assistant([{ type: "text", text: long }]));
		expect(out).toBe(`${"x".repeat(60)}…`);
	});

	it("falls back to thinking when the message carries no text", () => {
		expect(describeActivity(noTools, assistant([{ type: "thinking", thinking: "hmm" }]))).toBe("thinking…");
		expect(describeActivity(noTools, assistant([{ type: "toolCall", id: "t", name: "read", arguments: {} }]))).toBe(
			"thinking…",
		);
		expect(
			describeActivity(noTools, assistant([{ type: "image", data: "AAAA", mimeType: "image/png" }])),
		).toBe("thinking…");
	});

	it("falls back to thinking without a message", () => {
		expect(describeActivity(noTools, undefined)).toBe("thinking…");
		expect(describeActivity(noTools)).toBe("thinking…");
	});
});
