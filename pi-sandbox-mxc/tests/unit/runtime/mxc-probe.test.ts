import { describe, expect, it, vi } from "vitest";
import { mxcProbeMain, parseMxcProbeOutput } from "../../../src/runtime/mxc-probe.js";

function support(backend: string) {
	return {
		isSupported: true,
		availableMethods: [backend],
		...(backend === "processcontainer" ? { isolationTier: "base-container" } : {}),
		...(backend === "bubblewrap" ? { bubblewrapNetwork: { proxyEnforcement: "supported", warnings: [] } } : {}),
	};
}

function windowsProbe() {
	return {
		tier: "base-container",
		warnings: [],
		probes: { baseContainerSupportsDenyPaths: true },
	};
}

async function runProbe(argv: string[], sdk: object, input?: string) {
	let output = "";
	const stdout = { write: vi.fn((chunk: string) => { output += chunk; return true; }) };
	const importSdk = vi.fn(async () => sdk);
	const code = await mxcProbeMain(argv, { importSdk, stdout, input } as never);
	return { code, output, stdout, importSdk };
}

describe("standalone MXC probe", () => {
	it.each([
		["processcontainer", { tier: "base-container", denyPaths: true }],
		["bubblewrap", { network: true }],
		["seatbelt", {}],
	] as const)("uses getPlatformSupport for %s and emits one safe JSON line", async (backend, facts) => {
		const sdk = {
			getPlatformSupport: vi.fn(() => support(backend)),
			probe: vi.fn(() => windowsProbe()),
		};
		const result = await runProbe(["--backend", backend], sdk);
		expect(result.code).toBe(0);
		expect(result.output.trim().split("\n")).toHaveLength(1);
		expect(JSON.parse(result.output)).toMatchObject({
			available: true,
			backend,
			platformSupported: true,
			backendAvailable: true,
			...facts,
		});
		expect(sdk.getPlatformSupport).toHaveBeenCalledOnce();
		if (backend === "processcontainer") expect(sdk.probe).toHaveBeenCalledOnce();
		else expect(sdk.probe).not.toHaveBeenCalled();
	});

	it("requires Bubblewrap's egress network toolchain instead of applying Windows facts", async () => {
		const sdk = {
			getPlatformSupport: () => ({
				...support("bubblewrap"),
				bubblewrapNetwork: { proxyEnforcement: "unsupported", warnings: ["missing tools"] },
			}),
			probe: vi.fn(() => windowsProbe()),
		};
		const result = await runProbe(["--backend", "bubblewrap"], sdk);
		expect(JSON.parse(result.output)).toMatchObject({ available: false, network: false });
		expect(sdk.probe).not.toHaveBeenCalled();
	});

	it("fails closed when support and per-backend availability contradict each other", async () => {
		const sdk = {
			getPlatformSupport: () => ({
				...support("seatbelt"),
				unavailableReasons: { seatbelt: "native asset missing" },
			}),
		};
		const result = await runProbe(["--backend", "seatbelt"], sdk);
		expect(JSON.parse(result.output).available).toBe(false);
	});

	it("reads the complete Windows request only from stdin", async () => {
		const request = {
			command: "pwsh.exe -Command echo",
			environment: { PRIVATE_VALUE: "request-environment-secret" },
			containment: { type: "processcontainer" },
		};
		const sdk = { probe: vi.fn(() => windowsProbe()) };
		const result = await runProbe(
			["--backend", "processcontainer", "--request"],
			sdk,
			JSON.stringify(request),
		);
		expect(sdk.probe).toHaveBeenCalledExactlyOnceWith(request);
		expect(JSON.parse(result.output)).toMatchObject({
			available: true,
			backend: "processcontainer",
			request: true,
			tier: "base-container",
			denyPaths: true,
		});
		expect(result.output).not.toContain("request-environment-secret");
		expect(result.output).not.toContain("PRIVATE_VALUE");
	});

	it("sanitizes diagnostic controls without serializing native details or the request environment", async () => {
		const error = Object.assign(new Error("native\u0000 \u001b[31mrequest\u001b[0m\u009f probe\n failed"), {
			details: { native: "native-detail-secret" },
		});
		const sdk = { probe: () => { throw error; } };
		const result = await runProbe(
			["--backend", "processcontainer", "--request"],
			sdk,
			JSON.stringify({ environment: { PRIVATE_VALUE: "environment-secret" } }),
		);
		const verdict = JSON.parse(result.output);
		expect(verdict).toMatchObject({ available: false, detail: "native [31mrequest [0m probe failed" });
		expect(verdict.detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
		expect(result.output).not.toContain("\u001b");
		expect(result.output).not.toContain("\u0000");
		expect(result.output).not.toContain("native-detail-secret");
		expect(result.output).not.toContain("environment-secret");
	});
});

describe("parseMxcProbeOutput", () => {
	const windows = {
		available: true,
		backend: "processcontainer",
		platformSupported: true,
		backendAvailable: true,
		tier: "base-container",
		denyPaths: true,
	};

	it("accepts complete host and request verdicts", () => {
		expect(parseMxcProbeOutput(`${JSON.stringify(windows)}\n`, "processcontainer").usable).toBe(true);
		expect(
			parseMxcProbeOutput(
				JSON.stringify({ ...windows, request: true }),
				"processcontainer",
				true,
			).usable,
		).toBe(true);
		expect(parseMxcProbeOutput(JSON.stringify({
			available: true,
			backend: "bubblewrap",
			platformSupported: true,
			backendAvailable: true,
			network: true,
		}), "bubblewrap").usable).toBe(true);
	});

	it.each([
		["empty", ""],
		["whitespace", " \n"],
		["malformed", "not json\n"],
		["two lines", `${JSON.stringify(windows)}\n${JSON.stringify(windows)}\n`],
		["scalar", "42"],
		["array", "[]"],
		["wrong backend", JSON.stringify({ ...windows, backend: "bubblewrap" })],
		["non-boolean availability", JSON.stringify({ ...windows, available: "true" })],
		["available contradiction", JSON.stringify({ ...windows, platformSupported: false })],
		["backend contradiction", JSON.stringify({ ...windows, backendAvailable: false })],
		["old tier", JSON.stringify({ ...windows, tier: "appcontainer-bfs" })],
		["deny false", JSON.stringify({ ...windows, denyPaths: false })],
		["deny malformed", JSON.stringify({ ...windows, denyPaths: "true" })],
		["host output for request", JSON.stringify(windows)],
	])("rejects %s", (_name, output) => {
		const request = _name === "host output for request";
		expect(parseMxcProbeOutput(output, "processcontainer", request).usable).toBe(false);
	});

	it("does not reuse Windows tier and deny requirements for POSIX", () => {
		const output = JSON.stringify({
			available: true,
			backend: "seatbelt",
			platformSupported: true,
			backendAvailable: true,
		});
		expect(parseMxcProbeOutput(output, "seatbelt").usable).toBe(true);
	});
});
