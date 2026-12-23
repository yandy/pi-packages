import { describe, expect, it } from "vitest";
import type { ContainerRequestInput } from "../../../src/backends/types.js";
import { buildContainerRequest, buildFilesystemPolicy } from "../../../src/runtime/mxc-policy.js";

const bubblewrapReadonlyRoots = ["/bin", "/home", "/tmp", "/usr"] as const;

const macNetworkMachLookups = [
	"com.apple.bsd.dirhelper",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.SecurityServer",
	"com.apple.networkd",
	"com.apple.ocspd",
	"com.apple.trustd",
	"com.apple.trustd.agent",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
	"com.apple.dnssd.service",
	"com.apple.mDNSResponder",
	"com.apple.mDNSResponderHelper",
	"com.apple.mDNSResponder_Helper",
	"com.apple.mDNSResponder.dnsproxy",
	"com.apple.mDNSResponder.uds",
];

const linuxInput: ContainerRequestInput = {
	backend: "bubblewrap",
	mode: "workspace-write",
	workspaceRoot: "/work",
	tempRoot: "/tmp/session",
	extraRoots: ["/opt/cache", "/work/.pi/nested", "/work", "/opt/cache"],
	bubblewrapReadonlyRoots,
	protectedProjectRoot: {
		lexicalPath: "/work/.pi",
		canonicalPath: "/work/.pi",
	},
	probeTimeoutMs: 5000,
	command: ["/bin/echo", "hello world"],
	workingDirectory: "/work",
	environment: {
		PATH: "/usr/local/bin:/usr/bin",
		HOME: "/home/test",
		TMPDIR: "/tmp/session",
		TMP: "/tmp/session",
		TEMP: "/tmp/session",
		LC_ALL: "C.UTF-8",
	},
};

const macInput: ContainerRequestInput = {
	backend: "seatbelt",
	mode: "workspace-write",
	workspaceRoot: "/work",
	tempRoot: "/tmp/session",
	extraRoots: ["/opt/cache"],
	protectedProjectRoot: {
		lexicalPath: "/work/.pi",
		canonicalPath: "/work/.pi",
	},
	probeTimeoutMs: 5000,
	command: ["/bin/echo", "hello world"],
	workingDirectory: "/work/project",
	environment: {
		PATH: "/opt/homebrew/bin:/usr/bin",
		HOME: "/Users/test",
		TMPDIR: "/tmp/session",
		TMP: "/tmp/session",
		TEMP: "/tmp/session",
	},
};

const windowsInput: ContainerRequestInput = {
	backend: "processcontainer",
	mode: "workspace-write",
	workspaceRoot: "C:\\work",
	tempRoot: "D:\\Temp\\session",
	extraRoots: ["E:\\Cache", "C:\\work\\.pi\\nested", "D:\\RealConfig\\child", "c:\\WORK"],
	protectedProjectRoot: {
		lexicalPath: "C:\\work\\.pi",
		canonicalPath: "D:\\RealConfig",
	},
	probeTimeoutMs: 5000,
	command: ["pwsh.exe", "-NoProfile"],
	workingDirectory: "C:\\work",
	environment: {
		SystemRoot: "C:\\Windows",
		localappdata: "C:\\Users\\test\\AppData\\Local",
		TEMP: "D:\\Temp\\session",
		TMP: "D:\\Temp\\session",
		TMPDIR: "D:\\Temp\\session",
		Path: "C:\\Windows\\System32",
		PSModulePath: "C:\\Program Files\\PowerShell\\Modules",
		SystemDrive: "C:",
	},
	volumeRoots: ["C:\\", "D:\\", "F:\\"],
};

describe("Bubblewrap request policy", () => {
	it("constructs the literal filesystem, network, environment, cwd and containment request", () => {
		const linux = buildFilesystemPolicy(linuxInput);
		const linuxRequest = buildContainerRequest(linuxInput);

		expect(linux.readonlyPaths).toEqual(bubblewrapReadonlyRoots);
		expect(linux.readwritePaths).toEqual(["/work", "/tmp/session", "/opt/cache"]);
		expect(linux.deniedPaths).toContain("/work/.pi");
		expect(linux.readwritePaths).not.toContain("/work/.pi/nested");
		expect(linux).toEqual({
			readonlyPaths: bubblewrapReadonlyRoots,
			readwritePaths: ["/work", "/tmp/session", "/opt/cache"],
			deniedPaths: ["/work/.pi"],
		});
		expect(linuxRequest.network).toEqual({
			egress: { default: "allow" },
			ingress: { default: "deny", hostLoopback: "deny" },
		});
		expect(linuxRequest).toEqual({
			command: "'/bin/echo' 'hello world'",
			workingDirectory: "/work",
			environment: {
				PATH: "/usr/local/bin:/usr/bin",
				HOME: "/home/test",
				TMPDIR: "/tmp/session",
				TMP: "/tmp/session",
				TEMP: "/tmp/session",
				LC_ALL: "C.UTF-8",
			},
			filesystem: {
				readonlyPaths: bubblewrapReadonlyRoots,
				readwritePaths: ["/work", "/tmp/session", "/opt/cache"],
				deniedPaths: ["/work/.pi"],
				clearPolicyOnExit: true,
			},
			network: {
				egress: { default: "allow" },
				ingress: { default: "deny", hostLoopback: "deny" },
			},
			containment: { type: "bubblewrap" },
		});
		expect(linuxRequest).not.toHaveProperty("ui");
		expect(linuxRequest).not.toHaveProperty("timeoutMs");
		expect(linuxRequest).not.toHaveProperty("inheritDefaultEnvironment");
	});

	it("keeps the discovered Bubblewrap read-only roots in read-only mode and emits no write or deny roots", () => {
		expect(buildFilesystemPolicy({ ...linuxInput, mode: "read-only" })).toEqual({
			readonlyPaths: bubblewrapReadonlyRoots,
			readwritePaths: [],
			deniedPaths: [],
		});
	});

	it("uses the resolved Bubblewrap deny root while filtering lexical and resolved nested writes", () => {
		const filesystem = buildFilesystemPolicy({
			...linuxInput,
			protectedProjectRoot: {
				lexicalPath: "/work/.pi",
				canonicalPath: "/real/project-config",
			},
			extraRoots: [
				"/opt/cache",
				"/work/.pi/nested",
				"/real/project-config/child",
				"/work/.pix",
			],
		});
		expect(filesystem).toEqual({
			readonlyPaths: bubblewrapReadonlyRoots,
			readwritePaths: ["/work", "/tmp/session", "/opt/cache", "/work/.pix"],
			deniedPaths: ["/real/project-config"],
		});
	});

	it("fails closed when host readonly roots were not discovered", () => {
		expect(() => buildFilesystemPolicy({ ...linuxInput, bubblewrapReadonlyRoots: undefined })).toThrow(
			/bubblewrapReadonlyRoots/u,
		);
	});

	it.each([
		{ label: "workspace", override: { workspaceRoot: "/" } },
		{ label: "temp", override: { tempRoot: "/" } },
		{ label: "extra", override: { extraRoots: ["/"] } },
	])("rejects / as a Bubblewrap $label write root even when discovery returned no roots", ({ override }) => {
		expect(() => buildFilesystemPolicy({
			...linuxInput,
			...override,
			bubblewrapReadonlyRoots: [],
		})).toThrow(/must not be the filesystem root/u);
	});

	it.each(["/dev", "/dev/", "/dev//", "//dev", "/proc", "/proc/", "/proc/."])(
		"rejects %s as a Bubblewrap write root",
		(root) => {
			expect(() => buildFilesystemPolicy({ ...linuxInput, workspaceRoot: root })).toThrow(
				/backend-managed/u,
			);
		},
	);
});

describe("Seatbelt request policy", () => {
	it("constructs the literal all-allow network and restricted UI request", () => {
		const mac = buildFilesystemPolicy(macInput);
		const macRequest = buildContainerRequest(macInput);

		expect(mac).toEqual({
			readonlyPaths: ["/"],
			readwritePaths: ["/work", "/tmp/session", "/opt/cache", "/private/var/run/mDNSResponder"],
			deniedPaths: ["/work/.pi"],
		});
		expect(macRequest).toEqual({
			command: "'/bin/echo' 'hello world'",
			workingDirectory: "/work/project",
			environment: {
				PATH: "/opt/homebrew/bin:/usr/bin",
				HOME: "/Users/test",
				TMPDIR: "/tmp/session",
				TMP: "/tmp/session",
				TEMP: "/tmp/session",
			},
			filesystem: {
				readonlyPaths: ["/"],
				readwritePaths: ["/work", "/tmp/session", "/opt/cache", "/private/var/run/mDNSResponder"],
				deniedPaths: ["/work/.pi"],
				clearPolicyOnExit: true,
			},
			network: {
				egress: { default: "allow" },
				ingress: { default: "allow", hostLoopback: "allow" },
			},
			ui: { disable: false, clipboard: "none", allowInputInjection: false },
			containment: {
				type: "seatbelt",
				config: { nestedPty: true, keychainAccess: false, extraMachLookups: macNetworkMachLookups },
			},
		});
	});

	it("keeps only the resolver socket as a network exception in read-only mode", () => {
		const request = buildContainerRequest({ ...macInput, mode: "read-only" });
		expect(request.filesystem.readwritePaths).toEqual(["/private/var/run/mDNSResponder"]);
		expect(request.containment).toEqual({
			type: "seatbelt",
			config: { nestedPty: true, keychainAccess: false, extraMachLookups: macNetworkMachLookups },
		});
	});

	it("leaves the lexical root for Seatbelt to resolve while filtering both alias trees", () => {
		const filesystem = buildFilesystemPolicy({
			...macInput,
			protectedProjectRoot: {
				lexicalPath: "/work/.pi",
				canonicalPath: "/private/real/project-config",
			},
			extraRoots: ["/work/.pi/nested", "/private/real/project-config/child", "/opt/cache"],
		});
		expect(filesystem).toEqual({
			readonlyPaths: ["/"],
			readwritePaths: ["/work", "/tmp/session", "/opt/cache", "/private/var/run/mDNSResponder"],
			deniedPaths: ["/work/.pi"],
		});
	});
});

describe("ProcessContainer request policy", () => {
	it("constructs the literal volume, deny, environment, network, UI and backend posture", () => {
		const windows = buildFilesystemPolicy(windowsInput);
		const windowsRequest = buildContainerRequest(windowsInput);

		expect(windows).toEqual({
			readonlyPaths: ["C:\\", "D:\\", "F:\\", "E:\\"],
			readwritePaths: ["C:\\work", "D:\\Temp\\session", "E:\\Cache"],
			deniedPaths: ["C:\\work\\.pi", "D:\\RealConfig"],
		});
		expect(windowsRequest).toEqual({
			command: "pwsh.exe -NoProfile",
			workingDirectory: "C:\\work",
			environment: {
				TEMP: "D:\\Temp\\session",
				TMP: "D:\\Temp\\session",
				TMPDIR: "D:\\Temp\\session",
				Path: "C:\\Windows\\System32",
				PSModulePath: "C:\\Program Files\\PowerShell\\Modules",
				SystemDrive: "C:",
				SYSTEMROOT: "C:\\Windows",
				LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
			},
			filesystem: {
				readonlyPaths: ["C:\\", "D:\\", "F:\\", "E:\\"],
				readwritePaths: ["C:\\work", "D:\\Temp\\session", "E:\\Cache"],
				deniedPaths: ["C:\\work\\.pi", "D:\\RealConfig"],
				clearPolicyOnExit: true,
			},
			network: {
				egress: { default: "allow" },
				ingress: { default: "allow", hostLoopback: "allow" },
			},
			ui: { disable: false, clipboard: "none", allowInputInjection: false },
			containment: {
				type: "processcontainer",
				config: {
					capabilities: ["registryRead"],
					ui: {
						isolation: "desktop",
						desktopSystemControl: false,
						systemSettings: "none",
						ime: false,
					},
				},
			},
		});
		expect(windowsRequest).not.toHaveProperty("timeoutMs");
		expect(windowsRequest).not.toHaveProperty("inheritDefaultEnvironment");
	});

	it("adds explicit drive and UNC roots without enumerating drives in the pure builder", () => {
		const filesystem = buildFilesystemPolicy({
			...windowsInput,
			workspaceRoot: "D:\\work",
			tempRoot: "\\\\Server\\Share\\temp",
			workingDirectory: "C:\\work\\nested",
			extraRoots: ["E:\\Cache"],
			protectedProjectRoot: undefined,
			volumeRoots: ["C:\\", "F:\\"],
		});
		expect(filesystem).toEqual({
			readonlyPaths: ["C:\\", "F:\\", "D:\\", "\\\\Server\\Share\\", "E:\\"],
			readwritePaths: ["D:\\work", "\\\\Server\\Share\\temp", "E:\\Cache"],
			deniedPaths: [],
		});
	});

	it("never emits ordinary write roots in read-only mode", () => {
		expect(buildFilesystemPolicy({ ...windowsInput, mode: "read-only" }).readwritePaths).toEqual([]);
	});

	it.each([
		{ label: "workspaceRoot", override: { workspaceRoot: "c:\\" } },
		{ label: "tempRoot", override: { tempRoot: "\\\\Server\\Share\\" } },
		{ label: "extra root", override: { extraRoots: ["E:\\"] } },
	])("rejects a Windows volume/share root supplied as $label in workspace-write", ({ override }) => {
		const input = { ...windowsInput, ...override };
		expect(() => buildFilesystemPolicy(input)).toThrow(
			/sandbox-mxc startup policy: .*must not be a Windows volume or UNC share root/,
		);
		expect(() => buildContainerRequest(input)).toThrow(
			/sandbox-mxc startup policy: .*must not be a Windows volume or UNC share root/,
		);
	});

	it("rejects empty volume discovery instead of returning a partial policy", () => {
		const input = { ...windowsInput, volumeRoots: [] };
		expect(() => buildFilesystemPolicy(input)).toThrow(/sandbox-mxc startup policy: .*non-empty volumeRoots/);
		expect(() => buildContainerRequest(input)).toThrow(/sandbox-mxc startup policy: .*non-empty volumeRoots/);
	});

	it.each(["SYSTEMROOT", "LOCALAPPDATA"])("fails closed when %s is missing", (required) => {
		const environment = { ...windowsInput.environment };
		for (const key of Object.keys(environment)) {
			if (key.toUpperCase() === required) delete environment[key];
		}
		expect(() => buildContainerRequest({ ...windowsInput, environment })).toThrow(new RegExp(required));
	});

	it("requires the narrow enumerator output instead of silently using a minimal volume policy", () => {
		expect(() => buildFilesystemPolicy({ ...windowsInput, volumeRoots: undefined })).toThrow(/volumeRoots/);
	});
});

describe("policy input validation", () => {
	it("rejects non-absolute and parent-traversing policy paths without normalizing them", () => {
		expect(() => buildFilesystemPolicy({ ...linuxInput, workspaceRoot: "work" })).toThrow(/absolute/);
		expect(() => buildFilesystemPolicy({ ...linuxInput, workspaceRoot: "/work/../outside" })).toThrow(/\.\./);
		expect(() => buildFilesystemPolicy({ ...windowsInput, workspaceRoot: "C:relative" })).toThrow(/absolute/);
		expect(() => buildFilesystemPolicy({ ...windowsInput, workspaceRoot: "C:\\work\\..\\outside" })).toThrow(
			/\.\./,
		);
	});

	it("rejects unsupported modes and backends instead of returning a fallback request", () => {
		expect(() =>
			buildContainerRequest({ ...linuxInput, mode: "danger-full-access" } as unknown as ContainerRequestInput),
		).toThrow(/mode/);
		expect(() =>
			buildContainerRequest({ ...linuxInput, backend: "unknown" } as unknown as ContainerRequestInput),
		).toThrow(/backend/);
	});
});
