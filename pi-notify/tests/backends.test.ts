import { describe, expect, it } from "vitest";
import { customNotifyBackend, defaultBackendFor } from "../src/backends.js";

const req = { title: "T", body: "B", urgency: "critical" };
const WINDOWS_SCRIPT = "C:\\pi-notify\\windows-toast.ps1";

describe("defaultBackendFor", () => {
	it.each(["linux", "darwin"] as const)("selects notify-send on %s", (platform) => {
		const backend = defaultBackendFor(platform);
		expect(backend.kind).toBe("notify-send");
		expect(backend.command).toBe("notify-send");
	});

	it("selects the PowerShell toast on win32", () => {
		const backend = defaultBackendFor("win32");
		expect(backend.kind).toBe("windows-toast");
		expect(backend.command).toBe("powershell.exe");
	});

	it("falls back to the first backend for an unlisted platform", () => {
		expect(defaultBackendFor("freebsd").kind).toBe("notify-send");
	});
});

describe("backend argv", () => {
	it("passes app name and urgency to notify-send", () => {
		expect(defaultBackendFor("linux").argv(req, { windowsScriptPath: WINDOWS_SCRIPT })).toEqual([
			"-a",
			"pi",
			"-u",
			"critical",
			"T",
			"B",
		]);
	});

	it("passes title, body, urgency and the script path to the toast helper", () => {
		expect(defaultBackendFor("win32").argv(req, { windowsScriptPath: WINDOWS_SCRIPT })).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			WINDOWS_SCRIPT,
			"-Title",
			"T",
			"-Body",
			"B",
			"-Urgency",
			"critical",
		]);
	});
});

describe("customNotifyBackend", () => {
	it("keeps the command and passes only title and body", () => {
		const backend = customNotifyBackend("my-notify");
		expect(backend.kind).toBe("custom");
		expect(backend.command).toBe("my-notify");
		expect(backend.argv(req, { windowsScriptPath: WINDOWS_SCRIPT })).toEqual(["T", "B"]);
	});

	it("keeps an empty body as the last argv", () => {
		const backend = customNotifyBackend("my-notify");
		expect(backend.argv({ ...req, body: "" }, { windowsScriptPath: WINDOWS_SCRIPT })).toEqual(["T", ""]);
	});
});
