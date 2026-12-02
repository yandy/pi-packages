export type DialogCancelReason = "timeout" | "abort";

export interface DialogCallOptions {
	signal: AbortSignal;
	timeout?: number;
}

export type DialogOutcome<T> = { status: "answered"; value: T } | { status: "cancelled"; reason: DialogCancelReason };

export interface DialogSettlement {
	readonly reason: DialogCancelReason | undefined;
	readonly timeout: number | undefined;
	run<T>(call: (opts: DialogCallOptions) => Promise<T>): Promise<DialogOutcome<T>>;
}

/**
 * Owns local cancellation for one logical dialog interaction. Sequential runs share one derived
 * signal, while each run arms and cleans up its own deadline and external abort listener.
 */
export function createDialogSettlement(options: {
	signal?: AbortSignal;
	timeout?: number;
	unrefTimer?: boolean;
}): DialogSettlement {
	const controller = new AbortController();
	const activeCancellations = new Set<(reason: DialogCancelReason) => void>();
	let reason: DialogCancelReason | undefined;

	const cancel = (next: DialogCancelReason): void => {
		if (reason !== undefined) return;
		// Record the outcome's cause before abort can synchronously make a host reject.
		reason = next;
		controller.abort();
		// Local cancellation becomes visible only after the host has been told to close its dialog.
		for (const settle of [...activeCancellations]) settle(next);
	};

	return {
		timeout: options.timeout,
		get reason() {
			return reason;
		},
		async run<T>(call: (opts: DialogCallOptions) => Promise<T>): Promise<DialogOutcome<T>> {
			if (reason === undefined && options.signal?.aborted === true) cancel("abort");
			if (reason !== undefined) return { status: "cancelled", reason };

			let timer: ReturnType<typeof setTimeout> | undefined;
			let settleCancellation: ((next: DialogCancelReason) => void) | undefined;
			const onAbort = (): void => cancel("abort");
			try {
				return await new Promise<DialogOutcome<T>>((resolve, reject) => {
					settleCancellation = (next) => resolve({ status: "cancelled", reason: next });
					activeCancellations.add(settleCancellation);
					options.signal?.addEventListener("abort", onAbort, { once: true });
					if (options.timeout !== undefined) {
						timer = setTimeout(() => cancel("timeout"), options.timeout);
						if (options.unrefTimer === true) timer.unref?.();
					}

					try {
						const host = call({ signal: controller.signal, timeout: options.timeout });
						// Subscribe immediately so every late settlement, especially rejection, is consumed.
						host.then(
							(value) => {
								if (reason === undefined) resolve({ status: "answered", value });
							},
							(error: unknown) => {
								if (reason === undefined) reject(error);
							},
						);
					} catch (error) {
						// A synchronous failure loses only to a local cancellation already recorded in this stack.
						if (reason === undefined) reject(error);
					}
				});
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				if (settleCancellation !== undefined) activeCancellations.delete(settleCancellation);
			}
		},
	};
}
