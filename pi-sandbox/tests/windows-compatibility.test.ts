import { describe, expect, it } from "vitest";
import {
	classifyWindowsCompatibility,
	windowsCompatibilityMarker,
	type WindowsCompatibilityKind,
} from "../src/windows-compatibility";

describe("Windows compatibility classification", () => {
	it.each([
		{
			label: "async Node pipe",
			command: "node script.js",
			exitCode: 1,
			stderr: "Error: spawn EPERM",
			kind: "node-piped-spawn",
		},
		{
			label: "sync Node pipe",
			command: "vitest run",
			exitCode: 1,
			stderr: "Error: spawnSync C:\\Program Files\\nodejs\\node.exe EPERM",
			kind: "node-piped-spawn",
		},
		{
			label: "Schannel symbolic error",
			command: "git push",
			exitCode: 128,
			stderr: "schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS",
			kind: "schannel",
		},
		{
			label: "Schannel numeric error",
			command: "curl.exe https://example.test",
			exitCode: 35,
			stderr: "curl: (35) schannel failure 0x8009030E",
			kind: "schannel",
		},
		{
			label: "MSYS signal pipe",
			command: "git push",
			exitCode: 0xc0000142,
			stderr: "*** fatal error - couldn't create signal pipe, Win32 error 5",
			kind: "msys-signal-pipe",
		},
		{
			label: "pnpm unsigned stack-overflow exit",
			command: "pnpm install",
			exitCode: 0xc00000fd,
			stderr: "thread 'early-link-4' has overflowed its stack",
			kind: "pnpm-stack-overflow",
		},
		{
			label: "pnpm folded PowerShell stack-overflow exit",
			command: "Set-Location app; pnpm install",
			exitCode: 1,
			stderr: "thread 'early-link-0' has overflowed its stack",
			kind: "pnpm-stack-overflow",
		},
		{
			label: "pnpm signed stack-overflow exit",
			command: "pnpm --dir app install --ignore-scripts",
			exitCode: -1073741571,
			stderr: "thread '<unknown>' has overflowed its stack",
			kind: "pnpm-stack-overflow",
		},
	] as const)("classifies $label", ({ command, exitCode, stderr, kind }) => {
		expect(classifyWindowsCompatibility(command, exitCode, stderr)).toBe(kind);
	});

	it.each([
		["exit 0", "node x", 0, "Error: spawn EPERM"],
		["null exit", "node x", null, "Error: spawn EPERM"],
		["spawn and EPERM on unrelated lines", "node x", 1, "spawn worker failed\nEPERM: operation not permitted, unlink 'C:\\x'"],
		["pnpm exec is not install", "pnpm exec cargo install", 1, "thread 'early-link-0' has overflowed its stack"],
		["pnpm dlx is not install", "pnpm dlx tool install", 0xc00000fd, "thread '<unknown>' has overflowed its stack"],
		["pnpm run is not install", "pnpm run install", 0xc00000fd, "thread '<unknown>' has overflowed its stack"],
		["unrelated EPERM", "node x", 1, "Error: read EPERM"],
		["spawn without EPERM", "node x", 1, "Error: spawn EACCES"],
		["arbitrary Rust crash", "cargo test", 0xc00000fd, "thread 'main' has overflowed its stack"],
		["pnpm without install", "pnpm exec node x", 0xc00000fd, "thread 'main' has overflowed its stack"],
		["pnpm wrong exit", "pnpm install", 1, "thread 'main' has overflowed its stack"],
		["pnpm crash without text", "pnpm install", 0xc00000fd, "unknown crash"],
		["MSYS without Win32 error 5", "git push", 1, "couldn't create signal pipe, Win32 error 2"],
		["unrelated credentials error", "tool", 1, "credentials unavailable"],
	] as const)("does not classify $label", (_label, command, exitCode, stderr) => {
		expect(classifyWindowsCompatibility(command, exitCode, stderr)).toBeUndefined();
	});

	it.each([
		"node-piped-spawn",
		"schannel",
		"msys-signal-pipe",
		"pnpm-stack-overflow",
	] as const)("marks %s as a compatibility limitation rather than a file denial", (kind: WindowsCompatibilityKind) => {
		const marker = windowsCompatibilityMarker(kind);
		expect(marker).toContain("Windows compatibility limitation");
		expect(marker).toContain(kind);
		expect(marker).not.toContain("file access denied");
	});
});
