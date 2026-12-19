import { describe, expect, it } from "vitest";

import {
	EXTENSION_SETTINGS_ROOT,
	asBoolean,
	asFiniteNumber,
	asInteger,
	asNonEmptyString,
	asRecord,
	asString,
	asStringArray,
	sanitizeFields,
	settingsSection,
} from "../src/settings.js";

describe("EXTENSION_SETTINGS_ROOT", () => {
	it("is the extensionSettings settings root", () => {
		expect(EXTENSION_SETTINGS_ROOT).toBe("extensionSettings");
	});
});

describe("asRecord", () => {
	it("accepts plain objects without copying them", () => {
		const value = { a: 1 };
		expect(asRecord(value)).toBe(value);
		expect(asRecord({})).toEqual({});
	});

	it.each([
		["an array", []],
		["null", null],
		["a string", "x"],
		["a number", 1],
		["a boolean", true],
		["undefined", undefined],
	])("rejects %s", (_label, value) => {
		expect(asRecord(value)).toBeUndefined();
	});
});

describe("settingsSection", () => {
	it("returns the raw namespace value", () => {
		const section = { a: 1 };
		expect(settingsSection({ extensionSettings: { "pi-x": section } }, "pi-x")).toBe(section);
		expect(settingsSection({ extensionSettings: { "pi-x": { a: 1 } } }, "pi-x")).toEqual({ a: 1 });
	});

	it("returns a malformed namespace value unchanged", () => {
		expect(settingsSection({ extensionSettings: { "pi-x": null } }, "pi-x")).toBeNull();
		expect(settingsSection({ extensionSettings: { "pi-x": [] } }, "pi-x")).toEqual([]);
		expect(settingsSection({ extensionSettings: { "pi-x": "bad" } }, "pi-x")).toBe("bad");
	});

	it("returns undefined when the root or namespace is absent", () => {
		expect(settingsSection({}, "pi-x")).toBeUndefined();
		expect(settingsSection({ extensionSettings: {} }, "pi-x")).toBeUndefined();
		expect(settingsSection({ extensionSettings: { "pi-y": {} } }, "pi-x")).toBeUndefined();
		expect(settingsSection({ extensionSettings: undefined }, "pi-x")).toBeUndefined();
	});

	it("ignores inherited extensionSettings and inherited namespace properties", () => {
		const inheritedRoot = Object.create({ extensionSettings: { "pi-x": { a: 1 } } }) as unknown;
		expect(settingsSection(inheritedRoot, "pi-x")).toBeUndefined();
		expect(settingsSection({ extensionSettings: {} }, "toString")).toBeUndefined();
		expect(settingsSection({ extensionSettings: {} }, "constructor")).toBeUndefined();
	});

	it.each([
		["null", null],
		["an array", []],
		["a string", "x"],
		["a number", 1],
		["a boolean", true],
	])("returns undefined when the settings root itself is %s", (_label, root) => {
		expect(settingsSection(root, "pi-x")).toBeUndefined();
	});

	it.each([
		["null", null],
		["an array", []],
		["a string", "x"],
		["a number", 1],
		["a boolean", true],
	])("returns undefined when extensionSettings is %s", (_label, extensionSettings) => {
		expect(settingsSection({ extensionSettings }, "pi-x")).toBeUndefined();
	});
});

describe("string guards", () => {
	it("asString accepts any string including the empty string and does not trim", () => {
		expect(asString("")).toBe("");
		expect(asString(" x ")).toBe(" x ");
	});

	it.each([1, true, null, undefined, {}, []])("asString rejects non-string %j", (value) => {
		expect(asString(value)).toBeUndefined();
	});

	it("asNonEmptyString rejects empty and whitespace-only strings", () => {
		expect(asNonEmptyString("")).toBeUndefined();
		expect(asNonEmptyString("   ")).toBeUndefined();
		expect(asNonEmptyString("\n\t")).toBeUndefined();
	});

	it("asNonEmptyString returns non-blank strings verbatim without trimming", () => {
		expect(asNonEmptyString(" x ")).toBe(" x ");
		expect(asNonEmptyString("x")).toBe("x");
	});

	it.each([1, false, null, undefined, {}, []])("asNonEmptyString rejects non-string %j", (value) => {
		expect(asNonEmptyString(value)).toBeUndefined();
	});
});

describe("asBoolean", () => {
	it("accepts only booleans", () => {
		expect(asBoolean(true)).toBe(true);
		expect(asBoolean(false)).toBe(false);
		expect(asBoolean("true")).toBeUndefined();
		expect(asBoolean(1)).toBeUndefined();
		expect(asBoolean(0)).toBeUndefined();
		expect(asBoolean(null)).toBeUndefined();
		expect(asBoolean(undefined)).toBeUndefined();
	});
});

describe("numeric guards", () => {
	it("asFiniteNumber accepts finite numbers and applies the inclusive minimum", () => {
		expect(asFiniteNumber(0)).toBe(0);
		expect(asFiniteNumber(1.5)).toBe(1.5);
		expect(asFiniteNumber(-2)).toBe(-2);
		expect(asFiniteNumber(0, { min: 0 })).toBe(0);
		expect(asFiniteNumber(3, { min: 0 })).toBe(3);
	});

	it("asFiniteNumber rejects non-finite and non-number values", () => {
		expect(asFiniteNumber(NaN)).toBeUndefined();
		expect(asFiniteNumber(Infinity)).toBeUndefined();
		expect(asFiniteNumber(-Infinity)).toBeUndefined();
		expect(asFiniteNumber("1")).toBeUndefined();
		expect(asFiniteNumber(null)).toBeUndefined();
		expect(asFiniteNumber(undefined)).toBeUndefined();
	});

	it("asFiniteNumber rejects values below the minimum", () => {
		expect(asFiniteNumber(-1, { min: 0 })).toBeUndefined();
		expect(asFiniteNumber(-0.1, { min: 0 })).toBeUndefined();
	});

	it("asInteger accepts only integers", () => {
		expect(asInteger(0)).toBe(0);
		expect(asInteger(2)).toBe(2);
		expect(asInteger(-3)).toBe(-3);
		expect(asInteger(1.5)).toBeUndefined();
		expect(asInteger(NaN)).toBeUndefined();
		expect(asInteger(Infinity)).toBeUndefined();
		expect(asInteger("2")).toBeUndefined();
	});

	it("asInteger applies inclusive minimum and maximum bounds", () => {
		expect(asInteger(1, { min: 1, max: 3 })).toBe(1);
		expect(asInteger(2, { min: 1, max: 3 })).toBe(2);
		expect(asInteger(3, { min: 1, max: 3 })).toBe(3);
		expect(asInteger(0, { min: 1, max: 3 })).toBeUndefined();
		expect(asInteger(4, { min: 1, max: 3 })).toBeUndefined();
		expect(asInteger(4, { max: 3 })).toBeUndefined();
		expect(asInteger(-1, { min: 0 })).toBeUndefined();
	});
});

describe("asStringArray", () => {
	it("accepts arrays made entirely of strings, including the empty array", () => {
		expect(asStringArray(["a", "b"])).toEqual(["a", "b"]);
		expect(asStringArray([])).toEqual([]);
	});

	it("rejects non-arrays and arrays containing any non-string", () => {
		expect(asStringArray(["a", 1])).toBeUndefined();
		expect(asStringArray(["a", null])).toBeUndefined();
		expect(asStringArray([{}])).toBeUndefined();
		expect(asStringArray("a")).toBeUndefined();
		expect(asStringArray(null)).toBeUndefined();
		expect(asStringArray(undefined)).toBeUndefined();
		expect(asStringArray({ 0: "a", length: 1 })).toBeUndefined();
	});

	it("rejects sparse arrays instead of skipping holes", () => {
		expect(asStringArray(new Array(2))).toBeUndefined();
		const trailingHole = ["a", "b"];
		trailingHole.length = 3;
		expect(asStringArray(trailingHole)).toBeUndefined();
	});
});

describe("sanitizeFields", () => {
	interface Settings {
		a?: string;
		n?: number;
		enabled?: boolean;
	}

	it("keeps only parser-backed valid fields and drops unknown keys", () => {
		expect(
			sanitizeFields<Settings>(
				{ a: "x", n: 2, extra: true },
				{ a: asString, n: (value) => asInteger(value) },
			),
		).toEqual({ a: "x", n: 2 });
	});

	it("omits absent and invalid fields", () => {
		expect(sanitizeFields<Settings>({ a: 1, n: "2" }, { a: asString, n: asInteger })).toEqual({});
		expect(sanitizeFields<Settings>({ extra: true }, { a: asString, n: asInteger })).toEqual({});
	});

	it("never reads unknown source fields, even through a throwing getter", () => {
		const raw = { a: "x" };
		Object.defineProperty(raw, "unknown", {
			enumerable: true,
			get() {
				throw new Error("unknown field was read");
			},
		});
		expect(sanitizeFields<Settings>(raw, { a: asString })).toEqual({ a: "x" });
	});

	it("retains falsy values when the parser accepts them", () => {
		expect(
			sanitizeFields<Settings>({ a: "", n: 0, enabled: false }, {
				a: asString,
				n: asInteger,
				enabled: asBoolean,
			}),
		).toEqual({ a: "", n: 0, enabled: false });
	});

	it.each([
		["null", null],
		["an array", []],
		["a string", "x"],
		["a number", 1],
		["undefined", undefined],
	])("returns {} for %s raw input", (_label, raw) => {
		expect(sanitizeFields<Settings>(raw, { a: asString, n: asInteger })).toEqual({});
	});
});
