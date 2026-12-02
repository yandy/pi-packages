/**
 * recover-subagents.ts — Rebuild navigable subagent descriptors from disk.
 *
 * When a session is resumed or forked, the in-memory `SubagentManager` starts
 * empty (the extension is re-instantiated per session). The child sessions'
 * transcripts still live on disk, and a `subagents:record` custom entry was
 * appended to the *parent* session file on each completion — carrying the
 * metadata (and, since this fix, the transcript `outputFile`) needed to label
 * and source them. This module parses those entries back into `EvictedSubagent`
 * descriptors so `/subagents:sessions` can show them again after resume/fork.
 *
 * Pure: takes the parent session file path, a `readFile` seam, and an optional
 * `exists` seam (defaults to a readFile-based probe), returns descriptors. The
 * default keeps the function free of direct `fs` calls; callers may pass
 * `fs.existsSync` to avoid reading the whole file just to check existence.
 */

import { join } from "node:path";
import { type CustomEntry, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { parseSubagentRecordData, SUBAGENT_RECORD_CUSTOM_TYPE } from "@yandy0725/pi-shared/subagent-contract";
import type { EvictedSubagent } from "../lifecycle/subagent-manager";
import type { SubagentStatus } from "../lifecycle/subagent-state";
import { deriveSubagentSessionDir } from "./session-dir";

/**
 * Statuses the manager can persist on a completion record. A record carrying anything else is
 * malformed: `EvictedSubagent.status` is a closed union that the session list switches on, so an
 * unrecognized string is dropped rather than cast into it.
 */
const PERSISTED_STATUSES = new Set<string>([
	"queued",
	"running",
	"completed",
	"steered",
	"aborted",
	"stopped",
	"error",
] satisfies SubagentStatus[]);

function isPersistedStatus(value: string): value is SubagentStatus {
	return PERSISTED_STATUSES.has(value);
}

/**
 * Read the parent session file and rebuild `EvictedSubagent` descriptors from
 * its `subagents:record` entries, most-recent-first. Records without an
 * `outputFile` are dropped — their transcript is not navigable from disk.
 *
 * Records are read through the shared `subagents:record` parser: entries whose payload is not an
 * object, or lacks a non-blank `id`/`status` (or carries a status outside `SubagentStatus`), are
 * skipped instead of becoming descriptors with holes.
 *
 * Returns `[]` when the parent session is not persisted (no file) or the file
 * cannot be read, so callers can invoke unconditionally on session start.
 */
export function recoverEvictedSubagents(
	parentSessionFile: string | undefined,
	readFile: (path: string) => string,
	exists: (path: string) => boolean = (path) => {
		try {
			readFile(path);
			return true;
		} catch {
			return false;
		}
	},
): EvictedSubagent[] {
	if (!parentSessionFile) return [];
	let entries: ReturnType<typeof parseSessionEntries>;
	try {
		entries = parseSessionEntries(readFile(parentSessionFile));
	} catch {
		return [];
	}

	const records = entries.filter(
		(entry): entry is CustomEntry =>
			entry.type === "custom" && (entry as CustomEntry).customType === SUBAGENT_RECORD_CUSTOM_TYPE,
	);

	const recovered: EvictedSubagent[] = [];
	// Derive the tasks directory once for fallback outputFile construction.
	// The empty cwd is harmless: when parentSessionFile is set, session-dir
	// derives the path from it and ignores cwd entirely.
	const tasksDir = deriveSubagentSessionDir(parentSessionFile, "");
	for (const entry of records) {
		// Shared parser: 缺 id/status 或非对象载荷 → undefined（跳过），可选字段有据可查的回落值。
		// startedAt 回落用条目自身的时间戳，让排序在坏记录上也有确定值。
		const data = parseSubagentRecordData(entry.data, Date.parse(entry.timestamp));
		if (data === undefined) continue;
		if (!isPersistedStatus(data.status)) continue;
		// Try to determine outputFile: prefer the persisted one, else construct
		// from the agent id and tasks directory (backwards compat for pre-fix records).
		let outputFile: string | undefined = data.outputFile;
		if (!outputFile) {
			const constructed = join(tasksDir, `${data.id}.jsonl`);
			// Confirm the session file is readable so the file-snapshot source
			// works later. The `exists` seam defaults to a readFile probe (pure);
			// callers may pass `fs.existsSync` to avoid reading the whole file.
			if (!exists(constructed)) continue; // session file doesn't exist — not navigable
			outputFile = constructed;
		}
		recovered.push({
			id: data.id,
			type: data.type,
			description: data.description,
			status: data.status,
			startedAt: data.startedAt,
			completedAt: data.completedAt,
			toolUses: data.toolUses ?? 0,
			modelName: data.modelName,
			thinking: data.thinking,
			outputFile,
			lifetimeUsage: data.lifetimeUsage,
			lifetimeCost: data.lifetimeCost,
		});
	}
	// Most-recent-first, matching listEvicted()'s ordering.
	recovered.sort((a, b) => b.startedAt - a.startedAt);
	return recovered;
}
