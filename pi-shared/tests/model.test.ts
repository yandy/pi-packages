import { describe, expect, it } from "vitest";

import { findBestModelMatch, formatModelList, formatModelRef, type ModelDescriptor } from "../src/model.js";

const opus46 = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
const opus45 = { id: "claude-opus-4-5-20250514", name: "Claude Opus 4.5", provider: "anthropic" };
const gpt = { id: "gpt-4o", name: "GPT-4o", provider: "openai" };
const models = [gpt, opus45, opus46];

describe("findBestModelMatch", () => {
	it("prefers the tighter id match for an ambiguous query", () => {
		expect(findBestModelMatch("OPUS", models)).toBe(opus46); // 更紧的 id match
	});

	it("matches a display name that keeps its punctuation", () => {
		expect(findBestModelMatch("Opus 4.5", models)).toBe(opus45); // display name
	});

	it("matches when every query part appears somewhere in the candidate", () => {
		expect(findBestModelMatch("anthropic 4.5", models)).toBe(opus45); // all parts
	});

	it("returns undefined when no candidate reaches the threshold", () => {
		expect(findBestModelMatch("missing", models)).toBeUndefined();
	});

	it("returns undefined for blank queries instead of matching the first candidate", () => {
		expect(findBestModelMatch("", models)).toBeUndefined();
		expect(findBestModelMatch("   ", models)).toBeUndefined();
	});

	it("does not trim a non-blank query before matching", () => {
		const displayNameMatch = { id: "model-a", name: "Claude Opus", provider: "test" };
		const idMatchIfTrimmed = { id: "opus-b", name: "B", provider: "test" };

		// The leading space excludes B's id-substring rule, leaving B at the 20-point all-parts score;
		// A still wins through its display name. Trimming would instead make B win by id substring.
		expect(findBestModelMatch(" opus", [displayNameMatch, idMatchIfTrimmed])).toBe(displayNameMatch);
	});

	it("returns undefined when there is no candidate at all", () => {
		expect(findBestModelMatch("opus", [])).toBeUndefined();
	});

	it("keeps the first candidate on a tie", () => {
		const tied = [
			{ id: "haiku-a", name: "Haiku A", provider: "test" },
			{ id: "haiku-b", name: "Haiku B", provider: "test" },
		];
		expect(findBestModelMatch("haiku", tied)).toBe(tied[0]);
	});

	it.each([
		["an exact id", "gpt-4o", gpt],
		["an exact full ref", "anthropic/claude-opus-4-6", opus46],
		["an id substring", "opus-4-6", opus46],
		["a display name substring", "4.5", opus45],
		["all query parts", "anthropic 4.6", opus46],
		["nothing above the threshold", "zzz", undefined],
	] as const)("matches %s", (_label, query, expected) => {
		expect(findBestModelMatch(query, models)).toBe(expected);
	});
});

describe("formatModelRef", () => {
	it("formats provider/id", () => {
		expect(formatModelRef(gpt)).toBe("openai/gpt-4o");
	});

	it("accepts a provider/id-only object", () => {
		const refOnly: Pick<ModelDescriptor, "provider" | "id"> = { provider: "openai", id: "gpt-4o" };
		expect(formatModelRef(refOnly)).toBe("openai/gpt-4o");
	});
});

describe("formatModelList", () => {
	it("indents, sorts by full ref and joins with newlines", () => {
		expect(formatModelList(models)).toBe(
			"  anthropic/claude-opus-4-5-20250514\n" +
				"  anthropic/claude-opus-4-6\n" +
				"  openai/gpt-4o",
		);
	});

	it("does not reorder the caller's array", () => {
		const originalOrder = models.map(formatModelRef);
		formatModelList(models);
		expect(models.map(formatModelRef)).toEqual(originalOrder);
	});

	it("returns an empty string for an empty list", () => {
		expect(formatModelList([])).toBe("");
	});
});
