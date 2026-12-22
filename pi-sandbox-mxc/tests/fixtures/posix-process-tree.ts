import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PosixTreeFixture {
	nonce: string;
	source: string;
	args: string[];
	heartbeat: string;
}

/**
 * Only the helper/parent argv names the parent marker; only the grandchild argv names its marker.
 * This lets host `ps` identify the tree even if a backend uses a PID namespace.
 */
export function createPosixTreeFixture(workspace: string): PosixTreeFixture {
	const nonce = randomUUID();
	const parentMarker = `mxc-parent-${nonce}.cjs`;
	const grandchildMarker = `mxc-grandchild-${nonce}.cjs`;
	const parentScript = join(workspace, parentMarker);
	const grandchildScript = join(workspace, grandchildMarker);
	const heartbeat = join(workspace, `mxc-heartbeat-${nonce}.txt`);
	writeFileSync(
		grandchildScript,
		`
const fs = require("node:fs");
const file = process.argv[2];
const beat = () => fs.writeFileSync(file, String(Date.now()));
beat();
setInterval(beat, 100);
process.stdout.write("grandchild-ready\\n");
`,
	);
	writeFileSync(
		parentScript,
		`
const path = require("node:path");
const { spawn } = require("node:child_process");
const nonce = path.basename(__filename).slice("mxc-parent-".length, -".cjs".length);
const directory = path.dirname(__filename);
const grandchild = spawn(process.execPath, [
  path.join(directory, "mxc-grandchild-" + nonce + ".cjs"),
  path.join(directory, "mxc-heartbeat-" + nonce + ".txt"),
], { stdio: ["ignore", "pipe", "inherit"] });
grandchild.stdout.once("data", () => process.stdout.write("mxc-tree-ready\\n"));
setInterval(() => {}, 1000);
`,
	);
	return { nonce, source: `require(process.argv[1]);`, args: [parentScript], heartbeat };
}

export interface PosixProcessIdentity {
	pid: number;
	startTime: string;
	marker: string;
	role: "parent" | "grandchild";
}

interface PosixProcessRecord {
	pid: number;
	startTime: string;
	command: string;
}

/** A bare PID is never an identity: start time and a per-process nonce marker must both match. */
function listPosixProcesses(): PosixProcessRecord[] {
	const result = spawnSync("ps", ["-A", "-o", "pid=", "-o", "lstart=", "-o", "command="], {
		encoding: "utf8",
		env: { ...process.env, LANG: "C", LC_ALL: "C" },
		timeout: 5000,
	});
	if (result.error !== undefined) throw new Error(`POSIX process inventory failed: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`POSIX process inventory exited ${String(result.status)}: ${result.stderr.trim()}`);
	const records: PosixProcessRecord[] = [];
	for (const line of result.stdout.split(/\r?\n/u)) {
		const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(line);
		if (match === null) continue;
		records.push({ pid: Number(match[1]), startTime: match[2], command: match[3] });
	}
	return records;
}

export function findPosixTreeIdentities(nonce: string): PosixProcessIdentity[] {
	const parentMarker = `mxc-parent-${nonce}.cjs`;
	const grandchildMarker = `mxc-grandchild-${nonce}.cjs`;
	const identities: PosixProcessIdentity[] = [];
	for (const record of listPosixProcesses()) {
		const role = record.command.includes(grandchildMarker)
			? "grandchild"
			: record.command.includes(parentMarker)
				? "parent"
				: undefined;
		if (role === undefined) continue;
		identities.push({
			pid: record.pid,
			startTime: record.startTime,
			marker: role === "grandchild" ? grandchildMarker : parentMarker,
			role,
		});
	}
	return identities;
}

export function originalPosixProcessStates(identities: readonly PosixProcessIdentity[]): boolean[] {
	const records = listPosixProcesses();
	return identities.map((identity) =>
		records.some(
			(record) =>
				record.pid === identity.pid &&
				record.startTime === identity.startTime &&
				record.command.includes(identity.marker),
		),
	);
}

/** Cleanup checks the same identity immediately before signalling and never kills a mismatched/reused PID. */
export function terminateVerifiedPosixProcesses(identities: readonly PosixProcessIdentity[]): string[] {
	if (identities.length === 0) return [];
	const records = listPosixProcesses();
	const failures: string[] = [];
	for (const identity of identities) {
		const current = records.find(
			(record) =>
				record.pid === identity.pid &&
				record.startTime === identity.startTime &&
				record.command.includes(identity.marker),
		);
		if (current === undefined) continue;
		try {
			process.kill(identity.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
			failures.push(`${identity.role} pid ${identity.pid}: ${String(error)}`);
		}
	}
	return failures;
}
