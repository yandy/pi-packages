import { afterEach, describe, expect, it } from "vitest";
import {
	getSubagentsService,
	publishSubagentsService,
	SUBAGENT_EVENTS,
	type SubagentsService,
	unpublishSubagentsService,
} from "../../src/service/service";

const SERVICE_KEY = Symbol.for("@yandy0725/pi-subagents:service");

describe("SubagentsService accessors", () => {
	afterEach(() => {
		// Clean up globalThis after each test
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- required to clean up Symbol-keyed global in tests
		delete (globalThis as Record<symbol, unknown>)[SERVICE_KEY];
	});

	it("publishes, retrieves and unpublishes the service on globalThis", () => {
		expect(getSubagentsService()).toBeUndefined();

		const mock = { spawn: () => "id" } as unknown as SubagentsService;
		publishSubagentsService(mock);
		expect((globalThis as Record<symbol, unknown>)[SERVICE_KEY]).toBe(mock);
		expect(getSubagentsService()).toBe(mock);

		unpublishSubagentsService();
		expect((globalThis as Record<symbol, unknown>)[SERVICE_KEY]).toBeUndefined();
		expect(getSubagentsService()).toBeUndefined();
	});
});

describe("SUBAGENT_EVENTS", () => {
	it("exports expected event channel constants", () => {
		expect(SUBAGENT_EVENTS.STARTED).toBe("subagents:started");
		expect(SUBAGENT_EVENTS.COMPLETED).toBe("subagents:completed");
		expect(SUBAGENT_EVENTS.FAILED).toBe("subagents:failed");
		expect(SUBAGENT_EVENTS.COMPACTED).toBe("subagents:compacted");
		expect(SUBAGENT_EVENTS.CREATED).toBe("subagents:created");
		expect(SUBAGENT_EVENTS.STEERED).toBe("subagents:steered");
	});

});
