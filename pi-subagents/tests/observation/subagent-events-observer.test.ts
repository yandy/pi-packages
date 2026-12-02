import { parseSubagentRecordData, SUBAGENT_RECORD_CUSTOM_TYPE } from "@yandy0725/pi-shared/subagent-contract";
import { describe, expect, it, vi } from "vitest";
import type { NotificationSystem } from "../../src/observation/notification";
import { SubagentEventsObserver } from "../../src/observation/subagent-events-observer";
import type { CompactionInfo } from "../../src/types";
import { createTestSubagent } from "../helpers/make-subagent";

function makeNotifications(): NotificationSystem {
	return {
		cancelNudge: vi.fn(),
		sendCompletion: vi.fn(),
		dispose: vi.fn(),
	};
}

function makeObserver(overrides?: Partial<{ notifications: NotificationSystem }>) {
	const emit = vi.fn<(channel: string, data: unknown) => void>();
	const appendEntry = vi.fn<(customType: string, data: unknown) => void>();
	const notifications = overrides?.notifications ?? makeNotifications();
	const observer = new SubagentEventsObserver({ emit, appendEntry, notifications });
	return { observer, emit, appendEntry, notifications };
}

describe("SubagentEventsObserver", () => {
	describe("onSubagentStarted", () => {
		it("emits subagents:started with id, type, description", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ id: "agent-1", type: "general-purpose", description: "do work" });

			observer.onSubagentStarted(record);

			expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:started", {
				id: "agent-1",
				type: "general-purpose",
				description: "do work",
			});
		});

		it("does not call appendEntry or notifications", () => {
			const { observer, appendEntry, notifications } = makeObserver();
			observer.onSubagentStarted(createTestSubagent());
			expect(appendEntry).not.toHaveBeenCalled();
			expect(notifications.sendCompletion).not.toHaveBeenCalled();
		});
	});

	describe("onSubagentCompleted", () => {
		it("emits subagents:completed for a successful agent", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ status: "completed" });

			observer.onSubagentCompleted(record);

			// Assert the payload against the record directly (not via buildEventData)
			// so a regression in buildEventData itself is caught by this test.
			expect(emit).toHaveBeenCalledWith(
				"subagents:completed",
				expect.objectContaining({ id: record.id, status: record.status, toolUses: record.toolUses }),
			);
		});

		it("emits subagents:failed for an error agent", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ status: "error", error: "boom" });

			observer.onSubagentCompleted(record);

			expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
		});

		it("emits subagents:failed for a stopped agent", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ status: "stopped" });

			observer.onSubagentCompleted(record);

			expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
		});

		it("emits subagents:failed for an aborted agent", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ status: "aborted" });

			observer.onSubagentCompleted(record);

			expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
		});

		it("calls appendEntry with subagents:record and the persisted fields", () => {
			const { observer, appendEntry } = makeObserver();
			const record = createTestSubagent({
				id: "agent-2",
				type: "Explore",
				description: "explore code",
				status: "completed",
				result: "found it",
				error: undefined,
				startedAt: 1000,
				completedAt: 2000,
				invocation: { runInBackground: true, modelName: "haiku", thinking: "high" },
				lifetimeUsage: { input: 500, output: 500, cacheWrite: 0, cost: { total: 0.1234 } },
			});

			observer.onSubagentCompleted(record);

			expect(appendEntry).toHaveBeenCalledExactlyOnceWith(SUBAGENT_RECORD_CUSTOM_TYPE, {
				id: "agent-2",
				type: "Explore",
				description: "explore code",
				status: "completed",
				result: "found it",
				error: undefined,
				startedAt: 1000,
				completedAt: 2000,
				toolUses: 3,
				modelName: "haiku",
				thinking: "high",
				outputFile: record.outputFile,
				lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
				lifetimeCost: 0.1234,
			});
		});

		it("persists a payload the shared record parser reads back without loss", () => {
			const { observer, appendEntry } = makeObserver();
			const record = createTestSubagent({
				id: "agent-3",
				type: "Explore",
				description: "explore code",
				status: "completed",
				result: "found it",
				startedAt: 1000,
				completedAt: 2000,
				invocation: { runInBackground: true, modelName: "haiku", thinking: "high" },
				lifetimeUsage: { input: 500, output: 500, cacheWrite: 0, cost: { total: 0.1234 } },
			});

			observer.onSubagentCompleted(record);

			const [customType, data] = appendEntry.mock.calls[0] ?? [];
			expect(customType).toBe("subagents:record");
			expect(parseSubagentRecordData(data, 999)).toEqual({
				id: "agent-3",
				type: "Explore",
				description: "explore code",
				status: "completed",
				result: "found it",
				startedAt: 1000,
				completedAt: 2000,
				toolUses: 3,
				modelName: "haiku",
				thinking: "high",
				outputFile: record.outputFile,
				lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
				lifetimeCost: 0.1234,
			});
		});

		it("calls notifications.sendCompletion when result is not consumed", () => {
			const notifications = makeNotifications();
			const { observer } = makeObserver({ notifications });
			const record = createTestSubagent({ status: "completed" });

			observer.onSubagentCompleted(record);

			expect(notifications.sendCompletion).toHaveBeenCalledExactlyOnceWith(record);
		});

		it("does not call sendCompletion when result is already consumed", () => {
			const notifications = makeNotifications();
			const { observer } = makeObserver({ notifications });
			const record = createTestSubagent({ status: "completed", toolCallId: "tc-1" });
			record.notification?.markConsumed();

			observer.onSubagentCompleted(record);

			expect(notifications.sendCompletion).not.toHaveBeenCalled();
		});
	});

	describe("onSubagentCompacted", () => {
		it("emits subagents:compacted with id, type, description, reason, tokensBefore, compactionCount", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({
				id: "agent-3",
				type: "Explore",
				description: "plan work",
				compactionCount: 1,
			});
			const info: CompactionInfo = { reason: "threshold", tokensBefore: 50_000 };

			observer.onSubagentCompacted(record, info);

			expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:compacted", {
				id: "agent-3",
				type: "Explore",
				description: "plan work",
				reason: "threshold",
				tokensBefore: 50_000,
				compactionCount: 1,
			});
		});

		it("does not call appendEntry or notifications", () => {
			const { observer, appendEntry, notifications } = makeObserver();
			const info: CompactionInfo = { reason: "manual", tokensBefore: 1000 };
			observer.onSubagentCompacted(createTestSubagent(), info);
			expect(appendEntry).not.toHaveBeenCalled();
			expect(notifications.sendCompletion).not.toHaveBeenCalled();
		});
	});

	describe("onSubagentCreated", () => {
		it("emits subagents:created with id, type, description, and isBackground: true", () => {
			const { observer, emit } = makeObserver();
			const record = createTestSubagent({ id: "agent-4", type: "general-purpose", description: "bg task" });

			observer.onSubagentCreated(record);

			expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:created", {
				id: "agent-4",
				type: "general-purpose",
				description: "bg task",
				isBackground: true,
			});
		});

		it("does not call appendEntry or notifications", () => {
			const { observer, appendEntry, notifications } = makeObserver();
			observer.onSubagentCreated(createTestSubagent());
			expect(appendEntry).not.toHaveBeenCalled();
			expect(notifications.sendCompletion).not.toHaveBeenCalled();
		});
	});
});
