import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { customRunnerBackend } from "../../../src/backends/custom";
import { bwrapBackend } from "../../../src/backends/bwrap";
import { confine } from "../../../src/confine";
import { prefixOf, readOnly as ro } from "./helpers";

const TEMP = "/session/temp";
const PI = join("/ws", CONFIG_DIR_NAME);
const noGpuDevices = () => [] as const;

describe("customRunnerBackend", () => {
	const backend = customRunnerBackend({ runnerCommand: ["myrunner", "--flag"], runnerFailureSignatures: ["myrunner: "] });

	it("argv is the custom command followed by the bwrap-dialect profile", () => {
		expect(prefixOf(backend, ro)).toEqual([
			"myrunner", "--flag",
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
		]);
	});

	it("keeps the bwrap capability rows, the bwrap + landlock dialects, and the configured failure signatures", () => {
		expect(backend.enforcement).toBe("full");
		expect(backend.processExtraRoots).toEqual(bwrapBackend.processExtraRoots);
		expect(backend.fenceExtraRoots).toEqual(bwrapBackend.fenceExtraRoots);
		expect(backend.supportsProjectConfig).toBe(true);
		expect(backend.denialSignatures).toEqual(["read-only file system", "permission denied"]);
		expect(backend.failureRules).toEqual([{ fatalSignatures: ["myrunner: "] }]);
		expect(backend.discoversGpuDevices).toBe(true);
	});
});

describe("confine with a custom runner", () => {
	it("runnerCommand override: bwrap-dialect profile appended, custom failure signatures", () => {
		const result = confine(["true"], "workspace-write", "/ws", { tempRoot: TEMP,
			runnerCommand: ["myrunner", "--flag"],
			runnerFailureSignatures: ["myrunner: "],
			hooks: { discoverGpuDevices: noGpuDevices },
		});
		expect(result.argv).toEqual([
			"myrunner", "--flag",
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", "/ws", "/ws",
			"--tmpfs", PI, "--remount-ro", PI, "--", "true",
		]);
		expect(result.enforcement).toBe("full");
		expect(result.denialSignatures).toEqual(["read-only file system", "permission denied"]);
		expect(result.runnerFailureRules).toEqual([{ fatalSignatures: ["myrunner: "] }]);
	});

	it("shares discovered devices with a custom bwrap runner", () => {
		const result = confine(["true"], "read-only", "/ws", { tempRoot: TEMP,
			runnerCommand: ["myrunner"],
			runnerFailureSignatures: ["myrunner: "],
			hooks: { discoverGpuDevices: () => ["/dev/nvidia0"] },
		});

		expect(result.argv).toEqual([
			"myrunner", "--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/nvidia0", "/dev/nvidia0",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true",
		]);
	});
});
