import { afterEach, describe, expect, it, vi } from "vitest";

import { createDialogSettlement } from "../src/dialog.js";

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function track(promise: Promise<unknown>) {
	const state = { settled: false };
	promise.then(
		() => {
			state.settled = true;
		},
		() => {
			state.settled = true;
		},
	);
	return state;
}

/** AbortSignal test double with an observable listener count. */
function fakeSignal(initiallyAborted = false) {
	let aborted = initiallyAborted;
	const listeners = new Set<() => void>();
	const signal = {
		get aborted() {
			return aborted;
		},
		addEventListener(type: string, listener: () => void) {
			if (type === "abort") listeners.add(listener);
		},
		removeEventListener(type: string, listener: () => void) {
			if (type === "abort") listeners.delete(listener);
		},
	} as unknown as AbortSignal;
	return {
		signal,
		abort() {
			if (aborted) return;
			aborted = true;
			for (const listener of [...listeners]) listener();
		},
		get listenerCount() {
			return listeners.size;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("createDialogSettlement answers and host failures", () => {
	it("returns a normal answer and forwards the configured call options", async () => {
		const settlement = createDialogSettlement({ timeout: 25 });
		const call = vi.fn(async () => "yes");

		await expect(settlement.run(call)).resolves.toEqual({ status: "answered", value: "yes" });
		expect(call).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal), timeout: 25 });
		expect(settlement.reason).toBeUndefined();
		expect(settlement.timeout).toBe(25);
	});

	it("distinguishes a host answer of undefined from local cancellation", async () => {
		const settlement = createDialogSettlement({});

		await expect(settlement.run(async () => undefined)).resolves.toEqual({ status: "answered", value: undefined });
		expect(settlement.reason).toBeUndefined();
	});

	it("rejects a synchronous host throw when no local cancellation exists", async () => {
		const settlement = createDialogSettlement({ timeout: 25 });
		const failure = new Error("sync host failure");

		await expect(
			settlement.run(() => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(settlement.reason).toBeUndefined();
	});

	it("rejects a host rejection when no local cancellation exists", async () => {
		const settlement = createDialogSettlement({ timeout: 25 });
		const failure = new Error("async host failure");

		await expect(settlement.run(() => Promise.reject(failure))).rejects.toBe(failure);
		expect(settlement.reason).toBeUndefined();
	});
});

describe("createDialogSettlement local cancellation", () => {
	it("settles a host that never answers at the timeout and aborts the derived signal", async () => {
		vi.useFakeTimers();
		const settlement = createDialogSettlement({ timeout: 100 });
		let hostSignal: AbortSignal | undefined;
		const pending = settlement.run((opts) => {
			hostSignal = opts.signal;
			return new Promise<string>(() => {});
		});
		const state = track(pending);

		await vi.advanceTimersByTimeAsync(99);
		expect(state.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "timeout" });
		await expect(settlement.run(() => new Promise<string>(() => {}))).resolves.toEqual({
			status: "cancelled",
			reason: "timeout",
		});
		expect(hostSignal?.aborted).toBe(true);
		expect(settlement.reason).toBe("timeout");
	});

	it("does not invoke the host for a pre-aborted external signal", async () => {
		const external = fakeSignal(true);
		const settlement = createDialogSettlement({ signal: external.signal, timeout: 100 });
		const call = vi.fn(async () => "unexpected");

		await expect(settlement.run(call)).resolves.toEqual({ status: "cancelled", reason: "abort" });
		expect(call).not.toHaveBeenCalled();
		expect(external.listenerCount).toBe(0);
		expect(settlement.reason).toBe("abort");
	});

	it("settles an in-flight abort even when the host ignores its signal", async () => {
		const external = fakeSignal();
		const settlement = createDialogSettlement({ signal: external.signal });
		let hostSignal: AbortSignal | undefined;
		const pending = settlement.run((opts) => {
			hostSignal = opts.signal;
			return new Promise<string>(() => {});
		});
		expect(external.listenerCount).toBe(1);

		external.abort();

		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "abort" });
		expect(hostSignal?.aborted).toBe(true);
		expect(external.listenerCount).toBe(0);
	});

	it("records the reason and aborts the derived controller before resolving local cancellation", async () => {
		const external = new AbortController();
		const settlement = createDialogSettlement({ signal: external.signal });
		const host = deferred<string>();
		const observations: string[] = [];
		const NativePromise = globalThis.Promise;
		const observingPromise = new Proxy(NativePromise, {
			construct(target, args, newTarget) {
				const executor = args[0] as (
					resolve: (value: unknown) => void,
					reject: (reason?: unknown) => void,
				) => void;
				return Reflect.construct(
					target,
					[
						(resolve: (value: unknown) => void, reject: (reason?: unknown) => void) => {
							executor(
								(value) => {
									observations.push("local resolve");
									resolve(value);
								},
								reject,
							);
						},
					],
					newTarget,
				);
			},
		});

		// Observe only the synchronous stack that constructs and settles the local outcome Promise.
		const pending = (() => {
			vi.stubGlobal("Promise", observingPromise);
			try {
				const result = settlement.run((opts) => {
					opts.signal.addEventListener("abort", () => {
						observations.push(`derived abort: ${settlement.reason}`);
					});
					return host.promise;
				});
				external.abort();
				return result;
			} finally {
				vi.unstubAllGlobals();
			}
		})();

		expect(observations).toEqual(["derived abort: abort", "local resolve"]);
		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "abort" });
	});

	it("keeps local cancellation when the host rejects synchronously inside its abort listener", async () => {
		vi.useFakeTimers();
		const settlement = createDialogSettlement({ timeout: 100 });
		const pending = settlement.run((opts) => {
			return new Promise<string>((_resolve, reject) => {
				opts.signal.addEventListener("abort", () => reject(new Error("reject on abort")), { once: true });
			});
		});

		await vi.advanceTimersByTimeAsync(100);

		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "timeout" });
	});

	it("keeps a local abort when the host throws after causing that abort", async () => {
		const external = new AbortController();
		const settlement = createDialogSettlement({ signal: external.signal });

		const outcome = await settlement.run(() => {
			external.abort();
			throw new Error("host failed after abort");
		});

		expect(outcome).toEqual({ status: "cancelled", reason: "abort" });
	});

	it("ignores a late host answer without changing the cancelled outcome", async () => {
		const external = new AbortController();
		const settlement = createDialogSettlement({ signal: external.signal });
		const host = deferred<string>();
		const pending = settlement.run(() => host.promise);
		external.abort();
		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "abort" });

		host.resolve("too late");

		await expect(Promise.resolve(pending)).resolves.toEqual({ status: "cancelled", reason: "abort" });
		expect(settlement.reason).toBe("abort");
	});

	it("consumes a late host rejection without an unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const external = new AbortController();
			const settlement = createDialogSettlement({ signal: external.signal });
			const host = deferred<string>();
			const pending = settlement.run(() => host.promise);
			external.abort();
			await expect(pending).resolves.toEqual({ status: "cancelled", reason: "abort" });

			host.reject(new Error("late host rejection"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.each(["timeout", "abort"] as const)(
		"keeps the first local reason when the first reason is %s and the second reenters",
		async (first) => {
			vi.useFakeTimers();
			const external = fakeSignal();
			const settlement = createDialogSettlement({ signal: external.signal, timeout: 100 });
			const call = vi.fn((opts: { signal: AbortSignal }) => {
				opts.signal.addEventListener(
					"abort",
					() => {
						// Reenter cancel before the first run settles and cleans up its timer/listener.
						if (first === "timeout") external.abort();
						else vi.advanceTimersByTime(100);
					},
					{ once: true },
				);
				return new Promise<string>(() => {});
			});
			const pending = settlement.run(call);

			if (first === "timeout") await vi.advanceTimersByTimeAsync(100);
			else external.abort();

			await expect(pending).resolves.toEqual({ status: "cancelled", reason: first });
			await expect(settlement.run(call)).resolves.toEqual({ status: "cancelled", reason: first });
			expect(call).toHaveBeenCalledTimes(1);
			expect(settlement.reason).toBe(first);
			expect(external.listenerCount).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		},
	);
});

describe("createDialogSettlement sequential runs and cleanup", () => {
	it("reuses one derived signal and gives every step a fresh full timeout", async () => {
		vi.useFakeTimers();
		const settlement = createDialogSettlement({ timeout: 100 });
		const hosts = [deferred<string>(), deferred<string>()];
		const signals: AbortSignal[] = [];
		const timeouts: Array<number | undefined> = [];
		let step = 0;
		const call = (opts: { signal: AbortSignal; timeout?: number }): Promise<string> => {
			signals.push(opts.signal);
			timeouts.push(opts.timeout);
			return hosts[step++]!.promise;
		};

		const first = settlement.run(call);
		await vi.advanceTimersByTimeAsync(60);
		hosts[0]!.resolve("first");
		await expect(first).resolves.toEqual({ status: "answered", value: "first" });
		expect(vi.getTimerCount()).toBe(0);

		const second = track(settlement.run(call));
		await vi.advanceTimersByTimeAsync(40);
		expect(second.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(59);
		expect(second.settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(signals).toHaveLength(2);
		expect(signals[1]).toBe(signals[0]);
		expect(timeouts).toEqual([100, 100]);
		expect(signals[0]?.aborted).toBe(true);
		expect(settlement.reason).toBe("timeout");
	});

	it("cleans the timer and external listener after a normal answer", async () => {
		vi.useFakeTimers();
		const external = fakeSignal();
		const settlement = createDialogSettlement({ signal: external.signal, timeout: 100 });

		await expect(settlement.run(async () => "done")).resolves.toEqual({ status: "answered", value: "done" });
		expect(external.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		external.abort();
		expect(settlement.reason).toBeUndefined();
	});

	it("cleans the timer and external listener after a host rejection", async () => {
		vi.useFakeTimers();
		const external = fakeSignal();
		const settlement = createDialogSettlement({ signal: external.signal, timeout: 100 });

		await expect(settlement.run(() => Promise.reject(new Error("host failure")))).rejects.toThrow("host failure");
		expect(external.listenerCount).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not arm a timer when timeout is undefined", async () => {
		vi.useFakeTimers();
		const settlement = createDialogSettlement({});
		const host = deferred<string>();
		const pending = settlement.run(() => host.promise);
		const state = track(pending);

		await vi.advanceTimersByTimeAsync(1_000_000);
		expect(state.settled).toBe(false);
		host.resolve("manual");
		await expect(pending).resolves.toEqual({ status: "answered", value: "manual" });
	});
});

describe("createDialogSettlement timer unref policy", () => {
	function mockTimer() {
		let fire: (() => void) | undefined;
		const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void) => {
			fire = handler;
			return timer;
		}) as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation((() => {}) as typeof clearTimeout);
		return {
			timer,
			fire: () => fire?.(),
		};
	}

	it("unrefs each run timer when requested", async () => {
		const clock = mockTimer();
		const settlement = createDialogSettlement({ timeout: 100, unrefTimer: true });
		const pending = settlement.run(() => new Promise<string>(() => {}));

		expect(clock.timer.unref).toHaveBeenCalledTimes(1);
		clock.fire();
		await expect(pending).resolves.toEqual({ status: "cancelled", reason: "timeout" });
	});

	it("leaves timers referenced by default", async () => {
		const clock = mockTimer();
		const settlement = createDialogSettlement({ timeout: 100 });
		const pending = settlement.run(async () => "done");

		expect(clock.timer.unref).not.toHaveBeenCalled();
		await expect(pending).resolves.toEqual({ status: "answered", value: "done" });
	});
});
