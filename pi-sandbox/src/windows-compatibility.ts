export type WindowsCompatibilityKind = "node-piped-spawn" | "schannel" | "msys-signal-pipe" | "pnpm-stack-overflow";

const MARKERS: Record<WindowsCompatibilityKind, string> = {
	"node-piped-spawn":
		"[sandbox: Windows compatibility limitation (node-piped-spawn): windows-acl cannot open libuv's default named-pipe client for piped stdio]",
	schannel:
		"[sandbox: Windows compatibility limitation (schannel): windows-acl restricted tokens cannot acquire SSPI credentials]",
	"msys-signal-pipe":
		"[sandbox: Windows compatibility limitation (msys-signal-pipe): windows-acl cannot reopen MSYS's default signal pipe]",
	"pnpm-stack-overflow":
		"[sandbox: Windows compatibility limitation (pnpm-stack-overflow): pnpm isolated linking crashes under the windows-acl Low-integrity token]",
};

/** Match a simple pnpm install invocation, excluding pnpm's other subcommands. */
function isPnpmInstallCommand(command: string): boolean {
	const match = /(?:^|[;&|{]\s*|\n)\s*pnpm(?:\.(?:cmd|ps1|exe))?\b([^\r\n;&|}]*)/iu.exec(command);
	if (match === null) return false;
	const args = (match[1] ?? "").replace(/"[^"]*"|'[^']*'/gu, '""');
	const install = /\binstall\b/iu.exec(args);
	if (install === null) return false;
	return !/(?:^|\s)(?:exec|dlx|run)(?:\s|$)/iu.test(args.slice(0, install.index));
}

/** Return a dedicated diagnostic for a known windows-acl toolchain limit. */
export function classifyWindowsCompatibility(
	command: string,
	exitCode: number | null,
	stderr: string,
): WindowsCompatibilityKind | undefined {
	if (exitCode === null || exitCode === 0) return undefined;
	if (/\bspawn(?:Sync)?\b[^\r\n]*\bEPERM\b/iu.test(stderr)) return "node-piped-spawn";
	if (/couldn't create signal pipe/iu.test(stderr) && /Win32 error 5/iu.test(stderr)) return "msys-signal-pipe";
	if (
		(exitCode === 1 || exitCode === 0xc00000fd || exitCode === -1073741571) &&
		isPnpmInstallCommand(command) &&
		/thread '(?:early-link-\d+|<unknown>)'[^\r\n]*has overflowed its stack/iu.test(stderr)
	) {
		return "pnpm-stack-overflow";
	}
	if (/SEC_E_NO_CREDENTIALS|0x8009030e/iu.test(stderr)) return "schannel";
	return undefined;
}

export function windowsCompatibilityMarker(kind: WindowsCompatibilityKind): string {
	return MARKERS[kind];
}
