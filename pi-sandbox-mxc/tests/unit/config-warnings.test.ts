import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	markProcessHasUI,
	processHasUI,
	reportConfigWarning,
	resetConfigWarningStateForTests,
	setConfigWarningSink,
	takeConfigWarnings,
} from "../../src/config-warnings";

beforeEach(() => {
	resetConfigWarningStateForTests();
});

afterEach(() => {
	resetConfigWarningStateForTests();
});

describe("config warnings sink", () => {
	it("buffers warnings before a UI sink exists without writing to the terminal", () => {
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const rawWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			reportConfigWarning("sandbox: boom");
			expect(takeConfigWarnings()).toEqual(["sandbox: boom"]);
			expect(rawWarn).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
		} finally {
			rawWarn.mockRestore();
			write.mockRestore();
		}
	});

	it("flushes buffered warnings in order and then sends new warnings directly", () => {
		reportConfigWarning("first");
		reportConfigWarning("second");
		const seen: string[] = [];
		setConfigWarningSink((message) => seen.push(message));
		expect(seen).toEqual(["first", "second"]);
		reportConfigWarning("third");
		expect(seen).toEqual(["first", "second", "third"]);
		expect(takeConfigWarnings()).toEqual([]);
	});

	it("buffers new warnings after the sink is removed", () => {
		const seen: string[] = [];
		setConfigWarningSink((message) => seen.push(message));
		setConfigWarningSink(null);
		reportConfigWarning("after shutdown");
		expect(seen).toEqual([]);
		expect(takeConfigWarnings()).toEqual(["after shutdown"]);
	});

	it("does not throw when a stale sink fails and retains that warning", () => {
		let calls = 0;
		setConfigWarningSink(() => {
			calls += 1;
			throw new Error("stale extension context");
		});
		expect(() => reportConfigWarning("warn me")).not.toThrow();
		expect(calls).toBe(1);
		expect(takeConfigWarnings()).toEqual(["warn me"]);
	});

	it("retains only warnings whose sink delivery failed during a flush", () => {
		reportConfigWarning("ok-1");
		reportConfigWarning("bad");
		reportConfigWarning("ok-2");
		const seen: string[] = [];
		setConfigWarningSink((message) => {
			if (message === "bad") throw new Error("nope");
			seen.push(message);
		});
		expect(seen).toEqual(["ok-1", "ok-2"]);
		expect(takeConfigWarnings()).toEqual(["bad"]);
	});

	it("shares the UI-seen flag through the MXC global runtime key", () => {
		expect(processHasUI()).toBe(false);
		markProcessHasUI();
		expect(processHasUI()).toBe(true);
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox-mxc:ui-seen")]).toBe(true);
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox:ui-seen")]).not.toBe(true);
	});
});
