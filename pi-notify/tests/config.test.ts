import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const settings = (notify: unknown) => ({ extensionSettings: { "pi-notify": notify } });

describe("loadConfig", () => {
	it("returns defaults for missing settings", () => {
		for (const snapshot of [undefined, {}, { extensionSettings: {} }, settings(undefined), settings(null)]) {
			expect(loadConfig(snapshot, "linux")).toEqual({
				enabled: true,
				backend: "notify-send",
				minDurationMs: 10000,
				urgencyDone: "normal",
				command: "notify-send",
			});
		}
	});

	it("ignores other extension namespaces", () => {
		const snapshot = { extensionSettings: { "pi-ask-user": { displayMode: "inline" } } };
		expect(loadConfig(snapshot, "linux")).toMatchObject({ enabled: true, command: "notify-send" });
	});

	it("accepts enabled false and ignores non-boolean values", () => {
		expect(loadConfig(settings({ enabled: false }), "linux").enabled).toBe(false);
		expect(loadConfig(settings({ enabled: true }), "linux").enabled).toBe(true);

		for (const enabled of ["false", "0", 0, 1, null]) {
			expect(loadConfig(settings({ enabled }), "linux").enabled).toBe(true);
		}
	});

	it.each([
		[5000, 5000],
		[0, 0],
	])("accepts minDurationMs %d", (value, expected) => {
		expect(loadConfig(settings({ minDurationMs: value }), "linux").minDurationMs).toBe(expected);
	});

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "5000", null])(
		"falls back to 10000 for invalid minDurationMs %j",
		(value) => {
			expect(loadConfig(settings({ minDurationMs: value }), "linux").minDurationMs).toBe(10000);
		},
	);

	it("selects the platform default backend and command", () => {
		expect(loadConfig(settings({}), "linux")).toMatchObject({ backend: "notify-send", command: "notify-send" });
		expect(loadConfig(settings({}), "darwin")).toMatchObject({ backend: "notify-send", command: "notify-send" });
		expect(loadConfig(settings({}), "win32")).toMatchObject({
			backend: "windows-toast",
			command: "powershell.exe",
		});
	});

	it("marks every explicit command as custom, including built-in names", () => {
		expect(loadConfig(settings({ command: "my-notify" }), "win32")).toMatchObject({
			backend: "custom",
			command: "my-notify",
		});
		expect(loadConfig(settings({ command: "powershell.exe" }), "win32").backend).toBe("custom");
		expect(loadConfig(settings({ command: "notify-send" }), "linux").backend).toBe("custom");
	});

	it("overrides completion urgency and command", () => {
		const config = loadConfig(settings({ urgencyDone: "critical", command: "my-notify" }), "linux");
		expect(config.urgencyDone).toBe("critical");
		expect(config.command).toBe("my-notify");
	});

	it("ignores non-string urgency and command", () => {
		const config = loadConfig(settings({ urgencyDone: 7, command: false }), "linux");
		expect(config.urgencyDone).toBe("normal");
		expect(config.command).toBe("notify-send");
		expect(config.backend).toBe("notify-send");
	});

	it("falls back to defaults for empty or whitespace-only urgency and command", () => {
		for (const urgencyDone of ["", "   "]) {
			for (const command of ["", "   "]) {
				const config = loadConfig(settings({ urgencyDone, command }), "linux");
				expect(config.urgencyDone).toBe("normal");
				expect(config.command).toBe("notify-send");
				expect(config.backend).toBe("notify-send");
			}
		}
	});
});
