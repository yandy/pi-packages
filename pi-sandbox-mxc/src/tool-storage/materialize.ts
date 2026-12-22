import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { reportConfigWarning } from "../config-warnings";
import { hostFor } from "../host";
import { canonicalizeTarget, canonicalPath } from "../policy";
import type { ToolStoragePlan } from "./detect";
import { comparablePath, isSameOrUnder, pathApi } from "./paths";

export interface ToolStorageMaterializeDeps {
	mkdir?: typeof mkdirSync;
	warn?: (message: string) => void;
}

function protectedRoots(plan: ToolStoragePlan): string[] {
	return [
		plan.agentDir,
		...[".ssh", ".aws", ".gnupg", ".docker", ".kube", ".config", CONFIG_DIR_NAME].map((name) =>
			pathApi(plan.platform).join(plan.home, name),
		),
	];
}

function unsafeWithProtectedRoots(
	path: string,
	plan: ToolStoragePlan,
	protectedRoots: readonly string[],
): string | null {
	const pathImpl = pathApi(plan.platform);
	if (!pathImpl.isAbsolute(path)) return "path is not absolute";
	const normalized = pathImpl.normalize(path);
	if (comparablePath(normalized, plan.platform) === comparablePath(pathImpl.parse(normalized).root, plan.platform)) {
		return "path is a filesystem root";
	}
	// An automatic root may live below home, but may never contain home itself.
	if (isSameOrUnder(plan.home, normalized, plan.platform)) return "path is home or one of its ancestors";
	for (const shared of plan.sharedRoots) {
		if (comparablePath(normalized, plan.platform) === comparablePath(shared, plan.platform))
			return "path is a shared base directory";
	}
	for (const protectedRoot of protectedRoots) {
		if (
			isSameOrUnder(normalized, protectedRoot, plan.platform) ||
			isSameOrUnder(protectedRoot, normalized, plan.platform)
		) {
			return "path overlaps a configuration, credential, or pi agent directory";
		}
	}
	return null;
}

/**
 * Pure lexical check used before any filesystem resolution is available. `protectedRootsOverride`
 * lets the caller pass the canonical spelling of the protected roots it already resolved.
 */
export function unsafeToolStorageRoot(
	path: string,
	plan: ToolStoragePlan,
	protectedRootsOverride?: readonly string[],
): string | null {
	return unsafeWithProtectedRoots(path, plan, protectedRootsOverride ?? protectedRoots(plan));
}

let warnedRoots = new Set<string>();

export function resetToolStorageWarnings(): void {
	warnedRoots = new Set();
}

export function materializeToolStorageRoots(plan: ToolStoragePlan, deps: ToolStorageMaterializeDeps = {}): string[] {
	// Windows ProcessContainer does not receive automatic tool-storage roots. Explicit
	// extraWritableDirs are resolved by config and never pass through this module.
	if (!hostFor(plan.platform).hasUids) return [];
	const mkdir = deps.mkdir ?? mkdirSync;
	const warn = deps.warn ?? reportConfigWarning;
	// Protected roots can themselves be links. Compare canonical targets too, so a
	// real path cannot evade the home/agent/credential boundary by changing spelling.
	const safetyPlan: ToolStoragePlan = {
		...plan,
		home: canonicalPath(plan.home),
		agentDir: canonicalPath(plan.agentDir),
		sharedRoots: plan.sharedRoots.map((root) => canonicalPath(root)),
	};
	// Keep both spellings of protected roots. In particular, ~/.ssh itself may be
	// a symlink and an override may name its real target directly.
	const canonicalProtectedRoots = protectedRoots(safetyPlan)
		.flatMap((path) => [path, canonicalPath(path)])
		.filter((path, index, all) => all.indexOf(path) === index);
	const result: string[] = [];
	const seen = new Set<string>();
	const reject = (path: string, reason: string): void => {
		const key = `${plan.workspaceRoot}\0${path}`;
		if (warnedRoots.has(key)) return;
		warnedRoots.add(key);
		warn(`sandbox: ignoring built-in tool storage root ${path}: ${reason}`);
	};
	for (const root of plan.roots) {
		const lexicalReason = unsafeToolStorageRoot(root.path, safetyPlan, canonicalProtectedRoots);
		if (lexicalReason !== null) {
			reject(root.path, lexicalReason);
			continue;
		}
		try {
			// Resolve the deepest existing ancestor before recursive mkdir. Otherwise a
			// safe-looking link could create a missing leaf inside a protected target.
			const beforeWrite = canonicalizeTarget(root.path);
			const beforeWriteReason = unsafeToolStorageRoot(beforeWrite, safetyPlan, canonicalProtectedRoots);
			if (beforeWriteReason !== null) {
				reject(root.path, `existing target ${beforeWrite}: ${beforeWriteReason}`);
				continue;
			}
			mkdir(root.path, { recursive: true });
			if (!statSync(root.path).isDirectory()) throw new Error("not a directory");
			const canonical = realpathSync.native(root.path);
			const canonicalReason = unsafeToolStorageRoot(canonical, safetyPlan, canonicalProtectedRoots);
			if (canonicalReason !== null) {
				reject(root.path, `real path ${canonical}: ${canonicalReason}`);
				continue;
			}
			const key = comparablePath(canonical, plan.platform);
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(canonical);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			reject(root.path, `${code ?? "initialization failed"}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return result;
}
