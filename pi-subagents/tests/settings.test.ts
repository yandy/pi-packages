import { describe, expect, it, vi } from "vitest";
import { loadSettings, SettingsManager } from "../src/settings";

/** Wrap a raw `pi-subagents` namespace value in the host settings snapshot shape. */
function snapshot(raw: unknown): unknown {
	return { extensionSettings: { "pi-subagents": raw } };
}

describe("loadSettings", () => {
	it("returns defaults when the namespace is absent", () => {
		expect(loadSettings({})).toEqual({});
		expect(loadSettings({ extensionSettings: {} })).toEqual({});
		expect(loadSettings(snapshot(undefined))).toEqual({});
	});

	it("returns defaults when the settings root or namespace is not an object", () => {
		expect(loadSettings(undefined)).toEqual({});
		expect(loadSettings(null)).toEqual({});
		expect(loadSettings([])).toEqual({});
		expect(loadSettings("settings")).toEqual({});
		expect(loadSettings({ extensionSettings: [] })).toEqual({});
		expect(loadSettings(snapshot(null))).toEqual({});
		expect(loadSettings(snapshot([]))).toEqual({});
		expect(loadSettings(snapshot("settings"))).toEqual({});
		expect(loadSettings(snapshot(42))).toEqual({});
	});

	it("accepts all numeric fields and modelTiers together", () => {
		const raw = {
			maxConcurrent: 16,
			defaultMaxTurns: 50,
			defaultTimeoutSeconds: 300,
			graceTurns: 10,
			modelTiers: { fast: "deepseek-flash", standard: "haiku", advanced: "qwen3.8-max" },
		};
		expect(loadSettings(snapshot(raw))).toEqual(raw);
	});

	it("ignores unknown fields", () => {
		expect(loadSettings(snapshot({ maxConcurrent: 2, futureField: "ignored" }))).toEqual({
			maxConcurrent: 2,
		});
	});

	it("keeps valid siblings when one field is invalid", () => {
		expect(
			loadSettings(
				snapshot({
					maxConcurrent: 4,
					defaultMaxTurns: -5,
					defaultTimeoutSeconds: 1.5,
					graceTurns: 3,
				}),
			),
		).toEqual({ maxConcurrent: 4, graceTurns: 3 });
	});

	describe("numeric ceilings and integer validation", () => {
		it.each([1, 1024])("accepts maxConcurrent=%i", (value) => {
			expect(loadSettings(snapshot({ maxConcurrent: value })).maxConcurrent).toBe(value);
		});

		it.each([0, 1025, 3.5, "4", null, Number.NaN])("drops invalid maxConcurrent=%j", (value) => {
			expect(loadSettings(snapshot({ maxConcurrent: value })).maxConcurrent).toBeUndefined();
		});

		it.each([0, 10_000])("accepts defaultMaxTurns=%i", (value) => {
			expect(loadSettings(snapshot({ defaultMaxTurns: value })).defaultMaxTurns).toBe(value);
		});

		it.each([-1, 10_001, 20.5, "20", null])("drops invalid defaultMaxTurns=%j", (value) => {
			expect(loadSettings(snapshot({ defaultMaxTurns: value })).defaultMaxTurns).toBeUndefined();
		});

		it.each([0, 86_400])("accepts defaultTimeoutSeconds=%i", (value) => {
			expect(loadSettings(snapshot({ defaultTimeoutSeconds: value })).defaultTimeoutSeconds).toBe(value);
		});

		it.each([-1, 86_401, 300.5, "300", null])("drops invalid defaultTimeoutSeconds=%j", (value) => {
			expect(loadSettings(snapshot({ defaultTimeoutSeconds: value })).defaultTimeoutSeconds).toBeUndefined();
		});

		it.each([1, 1_000])("accepts graceTurns=%i", (value) => {
			expect(loadSettings(snapshot({ graceTurns: value })).graceTurns).toBe(value);
		});

		it.each([0, 1_001, 3.5, "3", null])("drops invalid graceTurns=%j", (value) => {
			expect(loadSettings(snapshot({ graceTurns: value })).graceTurns).toBeUndefined();
		});
	});

	describe("modelTiers", () => {
		it("keeps only known tiers with non-empty trimmed strings", () => {
			expect(
				loadSettings(
					snapshot({
						modelTiers: {
							fast: "  deepseek-flash  ",
							standard: 42,
							advanced: "   ",
							turbo: "nonexistent",
						},
					}),
				).modelTiers,
			).toEqual({ fast: "deepseek-flash" });
		});

		it("accepts all three known tiers", () => {
			const modelTiers = { fast: "flash", standard: "sonnet", advanced: "opus" };
			expect(loadSettings(snapshot({ modelTiers })).modelTiers).toEqual(modelTiers);
		});

		it("drops modelTiers that is not a plain object", () => {
			expect(loadSettings(snapshot({ modelTiers: ["fast"] })).modelTiers).toBeUndefined();
			expect(loadSettings(snapshot({ modelTiers: "fast" })).modelTiers).toBeUndefined();
			expect(loadSettings(snapshot({ modelTiers: null })).modelTiers).toBeUndefined();
		});

		it("omits an empty tier map", () => {
			expect(loadSettings(snapshot({ modelTiers: {} })).modelTiers).toBeUndefined();
			expect(loadSettings(snapshot({ modelTiers: { fast: "   " } })).modelTiers).toBeUndefined();
		});
	});
});

describe("SettingsManager", () => {
	function makeManager(onMaxConcurrentChanged?: () => void) {
		const emit = vi.fn();
		const manager = new SettingsManager({ emit, onMaxConcurrentChanged });
		return { emit, manager };
	}

	it("starts with operational defaults and no tiers", () => {
		const { manager } = makeManager();
		expect(manager.maxConcurrent).toBe(4);
		expect(manager.defaultMaxTurns).toBeUndefined();
		expect(manager.defaultTimeoutSeconds).toBeUndefined();
		expect(manager.graceTurns).toBe(5);
		expect(manager.modelTiers).toEqual({});
	});

	describe("normalization", () => {
		it("maps 0 and undefined defaultMaxTurns to unlimited and clamps negative values to 1", () => {
			const { manager } = makeManager();
			manager.defaultMaxTurns = 10;
			expect(manager.defaultMaxTurns).toBe(10);
			manager.defaultMaxTurns = 0;
			expect(manager.defaultMaxTurns).toBeUndefined();
			manager.defaultMaxTurns = 10;
			manager.defaultMaxTurns = undefined;
			expect(manager.defaultMaxTurns).toBeUndefined();
			manager.defaultMaxTurns = -5;
			expect(manager.defaultMaxTurns).toBe(1);
		});

		it("maps 0 and undefined defaultTimeoutSeconds to unlimited and clamps negative values to 1", () => {
			const { manager } = makeManager();
			manager.defaultTimeoutSeconds = 300;
			expect(manager.defaultTimeoutSeconds).toBe(300);
			manager.defaultTimeoutSeconds = 0;
			expect(manager.defaultTimeoutSeconds).toBeUndefined();
			manager.defaultTimeoutSeconds = 300;
			manager.defaultTimeoutSeconds = undefined;
			expect(manager.defaultTimeoutSeconds).toBeUndefined();
			manager.defaultTimeoutSeconds = -5;
			expect(manager.defaultTimeoutSeconds).toBe(1);
		});

		it("clamps graceTurns and maxConcurrent to at least 1", () => {
			const { manager } = makeManager();
			manager.graceTurns = 0;
			manager.maxConcurrent = 0;
			expect(manager.graceTurns).toBe(1);
			expect(manager.maxConcurrent).toBe(1);
		});
	});

	describe("load()", () => {
		it("applies numeric settings and tier mappings", () => {
			const { manager } = makeManager();
			const loaded = manager.load(
				snapshot({
					maxConcurrent: 8,
					defaultMaxTurns: 50,
					defaultTimeoutSeconds: 300,
					graceTurns: 7,
					modelTiers: { fast: "flash", advanced: "opus" },
				}),
			);

			expect(loaded).toEqual({
				maxConcurrent: 8,
				defaultMaxTurns: 50,
				defaultTimeoutSeconds: 300,
				graceTurns: 7,
				modelTiers: { fast: "flash", advanced: "opus" },
			});
			expect(manager.maxConcurrent).toBe(8);
			expect(manager.defaultMaxTurns).toBe(50);
			expect(manager.defaultTimeoutSeconds).toBe(300);
			expect(manager.graceTurns).toBe(7);
			expect(manager.modelTiers).toEqual({ fast: "flash", advanced: "opus" });
		});

		it("invokes onMaxConcurrentChanged once when maxConcurrent is present", () => {
			const onMaxConcurrentChanged = vi.fn();
			const { manager } = makeManager(onMaxConcurrentChanged);

			manager.load(snapshot({ maxConcurrent: 8 }));

			expect(onMaxConcurrentChanged).toHaveBeenCalledTimes(1);
		});

		it("applies 0 turn and timeout values as unlimited", () => {
			const { manager } = makeManager();
			manager.load(snapshot({ defaultMaxTurns: 0, defaultTimeoutSeconds: 0 }));
			expect(manager.defaultMaxTurns).toBeUndefined();
			expect(manager.defaultTimeoutSeconds).toBeUndefined();
		});

		it("emits subagents:settings_loaded once per call with the parsed settings", () => {
			const { emit, manager } = makeManager();
			const first = { graceTurns: 7 };
			const second = { graceTurns: 9 };

			expect(manager.load(snapshot(first))).toEqual(first);
			expect(manager.load(snapshot(second))).toEqual(second);

			expect(emit).toHaveBeenCalledTimes(2);
			expect(emit).toHaveBeenNthCalledWith(1, "subagents:settings_loaded", { settings: first });
			expect(emit).toHaveBeenNthCalledWith(2, "subagents:settings_loaded", { settings: second });
		});

		it("emits empty parsed settings when the namespace is absent", () => {
			const { emit, manager } = makeManager();
			expect(manager.load({})).toEqual({});
			expect(emit).toHaveBeenCalledOnce();
			expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", { settings: {} });
		});
	});
});
