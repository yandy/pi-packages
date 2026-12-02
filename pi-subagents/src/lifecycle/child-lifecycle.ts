/**
 * child-lifecycle.ts — Child-execution lifecycle publisher.
 *
 * The core publishes its child-execution lifecycle as ordered events on the Pi
 * event bus; reactive consumers (permissions, telemetry, UI) subscribe rather
 * than the core reaching out to them (ADR 0002). The channel names and payload
 * shapes live in `@yandy0725/pi-shared/subagent-contract` so that consumers in
 * other packages cannot drift from the producer.
 *
 * The publisher takes an injected `emit` callback so this module stays free of
 * Pi SDK imports — `index.ts` wires it to `pi.events.emit`.
 */

import {
	type ChildCompletedEvent,
	type ChildDisposedEvent,
	type ChildSessionCreatedEvent,
	type ChildSpawningEvent,
	SUBAGENT_CHILD_COMPLETED,
	SUBAGENT_CHILD_DISPOSED,
	SUBAGENT_CHILD_SESSION_CREATED,
	SUBAGENT_CHILD_SPAWNING,
} from "@yandy0725/pi-shared/subagent-contract";

/** Narrow emit seam — injected, never imports the Pi SDK. */
export type LifecycleEmit = (channel: string, data: unknown) => void;

/** Publishes the child-execution lifecycle on the event bus. */
export interface ChildLifecyclePublisher {
	spawning(event: ChildSpawningEvent): void;
	sessionCreated(event: ChildSessionCreatedEvent): void;
	completed(event: ChildCompletedEvent): void;
	disposed(event: ChildDisposedEvent): void;
}

/** Build a publisher backed by an injected `emit` callback. */
export function createChildLifecyclePublisher(emit: LifecycleEmit): ChildLifecyclePublisher {
	return {
		spawning(event) {
			emit(SUBAGENT_CHILD_SPAWNING, event);
		},
		sessionCreated(event) {
			emit(SUBAGENT_CHILD_SESSION_CREATED, event);
		},
		completed(event) {
			emit(SUBAGENT_CHILD_COMPLETED, event);
		},
		disposed(event) {
			emit(SUBAGENT_CHILD_DISPOSED, event);
		},
	};
}
