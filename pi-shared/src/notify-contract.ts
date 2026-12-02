/**
 * Explicit desktop-notification request protocol shared by workspace extensions.
 *
 * The channel is a plain `pi.events` bus topic: producers emit a presentation-oriented
 * payload, `pi-notify` parses it and owns rendering, instance decoration and backend
 * delivery. This module owns only the wire name, the payload shape and the parser —
 * no host runtime imports and no cross-call state.
 *
 * Third-party extensions may still emit the payload by hand and unknown fields are
 * ignored; first-party extensions in this repo import the constant and the type
 * instead of re-writing the channel name.
 */

/** Bus topic carrying an explicit notification request. */
export const NOTIFY_REQUEST = "notify:request";

/** Delivery urgency as interpreted by the notifier backend. */
export type NotifyUrgency = "low" | "normal" | "critical";

/** Producer-facing payload: title is required, everything else is optional. */
export interface NotifyRequest {
	title: string;
	body?: string;
	urgency?: NotifyUrgency;
}

/**
 * Validate one bus payload into a `NotifyRequest`.
 *
 * Returns `undefined` for anything that is not an object with a non-blank string
 * title; unknown fields are dropped, the title is trimmed, and rendering defaults
 * (urgency, body) are left to the consumer.
 */
export function parseNotifyRequest(data: unknown): NotifyRequest | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const input = data as Record<string, unknown>;
	if (typeof input.title !== "string") return undefined;
	const title = input.title.trim();
	if (!title) return undefined;
	if (input.body !== undefined && typeof input.body !== "string") return undefined;
	if (input.urgency !== undefined && !["low", "normal", "critical"].includes(input.urgency as string)) return undefined;

	const request: NotifyRequest = { title };
	if (input.body !== undefined) request.body = input.body;
	if (input.urgency !== undefined) request.urgency = input.urgency as NotifyUrgency;
	return request;
}
