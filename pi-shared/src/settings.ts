/**
 * Settings extraction and field guards shared by workspace extensions.
 *
 * Consumers pass the settings snapshot obtained from the host; this module only
 * reads the `extensionSettings` root and validates individual values. It has no
 * host runtime imports, performs no file I/O and keeps no state between calls.
 */

/** Top-level `settings.json` key containing extension namespaces. */
export const EXTENSION_SETTINGS_ROOT = "extensionSettings";

/** A JSON object used as a settings record; arrays, `null` and primitives are rejected. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * Return one extension namespace from a host settings snapshot.
 *
 * The namespace value is returned as-is when present, even if malformed, so the
 * consumer can apply its own validation. `undefined` means the settings root or
 * the namespace is absent, or the root is not an object.
 */
export function settingsSection(settings: unknown, namespace: string): unknown {
	const root = asRecord(settings);
	if (!root || !Object.hasOwn(root, EXTENSION_SETTINGS_ROOT)) return undefined;
	const extensions = asRecord(root[EXTENSION_SETTINGS_ROOT]);
	if (!extensions || !Object.hasOwn(extensions, namespace)) return undefined;
	return extensions[namespace];
}

/** Validate one raw settings field; `undefined` means the field is absent or invalid. */
export type SettingParser<T> = (value: unknown) => T | undefined;

/**
 * Copy the fields named by `parsers` from `raw` into a partial settings object.
 *
 * Only parser keys are inspected; unknown source fields are ignored. A field is
 * omitted when its parser returns `undefined`, and non-record input yields `{}`.
 */
export function sanitizeFields<T extends object>(
	raw: unknown,
	parsers: { [K in keyof T]?: SettingParser<T[K]> },
): Partial<T> {
	const source = asRecord(raw);
	if (!source) return {};

	const result: Partial<T> = {};
	for (const key of Object.keys(parsers) as (keyof T & string)[]) {
		const parse = parsers[key];
		if (!parse) continue;
		const value = parse(source[key]);
		if (value !== undefined) result[key] = value;
	}
	return result;
}

/** Accept a string unchanged, including the empty string. */
export function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** Accept a string containing non-whitespace; return it unchanged (no trimming). */
export function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Accept only real booleans, never string or numeric representations. */
export function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/** Accept a finite number, optionally requiring `value >= range.min`. */
export function asFiniteNumber(value: unknown, range?: { min?: number }): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (range?.min !== undefined && value < range.min) return undefined;
	return value;
}

/** Accept an integer, optionally requiring it to stay within inclusive bounds. */
export function asInteger(value: unknown, range?: { min?: number; max?: number }): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	if (range?.min !== undefined && value < range.min) return undefined;
	if (range?.max !== undefined && value > range.max) return undefined;
	return value;
}

/** Accept an array whose entries are all strings; reject every other value. */
export function asStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	// `every` skips holes and iterator-based reads can observe inherited index
	// values, so require an own string at every position.
	for (let index = 0; index < value.length; index++) {
		if (!Object.hasOwn(value, index) || typeof value[index] !== "string") return undefined;
	}
	return value as string[];
}
