import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";

/** Wrap a pi-vision-tools section in the host settings snapshot shape. */
function settingsWith(section: unknown): unknown {
	return { extensionSettings: { "pi-vision-tools": section } };
}

describe("resolveConfig", () => {
	it("returns an empty config when settings or the namespace are absent", () => {
		expect(resolveConfig(undefined)).toEqual({});
		expect(resolveConfig(null)).toEqual({});
		expect(resolveConfig({})).toEqual({});
		expect(resolveConfig({ extensionSettings: {} })).toEqual({});
		expect(resolveConfig({ extensionSettings: null })).toEqual({});
		expect(resolveConfig(settingsWith(undefined))).toEqual({});
	});

	it("accepts a fully valid config", () => {
		const section = {
			model: "openai/gpt-4o",
			defaultThinkLevel: "high",
			compression: { maxDim: 800, jpegQuality: 70 },
		};
		expect(resolveConfig(settingsWith(section))).toEqual(section);
	});

	it("omits a non-string or blank model while keeping valid fields", () => {
		for (const model of [false, 42, "", "   "]) {
			expect(resolveConfig(settingsWith({ model, defaultThinkLevel: "high" }))).toEqual({
				defaultThinkLevel: "high",
			});
		}
	});

	it("omits an invalid defaultThinkLevel while keeping a valid model", () => {
		for (const defaultThinkLevel of ["ultra", "HIGH", 1, null]) {
			expect(resolveConfig(settingsWith({ model: "haiku", defaultThinkLevel }))).toEqual({ model: "haiku" });
		}
	});

	it.each([1, 10_000])("accepts compression.maxDim=%i", (maxDim) => {
		expect(resolveConfig(settingsWith({ compression: { maxDim } }))).toEqual({ compression: { maxDim } });
	});

	it.each([0, 10_001, 1.5, "800"])("rejects compression.maxDim=%s", (maxDim) => {
		expect(resolveConfig(settingsWith({ compression: { maxDim } }))).toEqual({});
	});

	it.each([1, 100])("accepts compression.jpegQuality=%i", (jpegQuality) => {
		expect(resolveConfig(settingsWith({ compression: { jpegQuality } }))).toEqual({
			compression: { jpegQuality },
		});
	});

	it.each([0, 101, 1.5, "70"])("rejects compression.jpegQuality=%s", (jpegQuality) => {
		expect(resolveConfig(settingsWith({ compression: { jpegQuality } }))).toEqual({});
	});

	it("drops invalid compression fields individually", () => {
		expect(
			resolveConfig(settingsWith({ compression: { maxDim: 0, jpegQuality: 70 } })),
		).toEqual({ compression: { jpegQuality: 70 } });
		expect(
			resolveConfig(settingsWith({ compression: { maxDim: 800, jpegQuality: 101 } })),
		).toEqual({ compression: { maxDim: 800 } });
	});

	it("ignores a non-object compression section", () => {
		for (const compression of [null, "800", 800, []]) {
			expect(resolveConfig(settingsWith({ model: "haiku", compression }))).toEqual({ model: "haiku" });
		}
	});

	it("strips unknown and legacy keys, including inside compression", () => {
		const section = {
			model: "haiku",
			enabled: "off",
			defaultReasoning: "high",
			extra: 1,
			compression: { maxDim: 800, unknown: true },
		};
		expect(resolveConfig(settingsWith(section))).toEqual({
			model: "haiku",
			compression: { maxDim: 800 },
		});
	});
});
