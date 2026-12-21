import { hostFor as sharedHostFor, type Host as SharedHost } from "@yandy0725/pi-shared/host";

/**
 * Host adapter: operating-system facts come from the shared adapter
 * (`@yandy0725/pi-shared/host`); this file keeps only the sandbox-specific support flag and
 * temp directory policy. `process.platform` is read only in `detectHost()`.
 */

export type { DirContext, DirConventions, PathSemantics } from "@yandy0725/pi-shared/host";
// `win32Paths` is re-exported only while the remaining fence tests are being trimmed.
export { posixPaths, win32Paths } from "@yandy0725/pi-shared/host";

/** Host adapter: the shared operating-system facts plus sandbox-specific policy. */
export interface Host extends SharedHost {
	/** False on Windows, where the extension stays inactive and warns instead of registering tools. */
	readonly supported: boolean;
	/** Base directory of the session temp root. */
	tempBaseDir(): string;
}

const hosts = new Map<NodeJS.Platform, Host>();

/** Host adapter of a platform; the same platform returns the same object. */
export function hostFor(platform: NodeJS.Platform): Host {
	let host = hosts.get(platform);
	if (host === undefined) {
		const shared = sharedHostFor(platform);
		host = {
			...shared,
			// The single Windows-specific runtime branch: index.ts turns this into an empty, warned extension.
			supported: platform !== "win32",
			tempBaseDir: () => shared.userTempDir("pi-sandbox"),
		};
		hosts.set(platform, host);
	}
	return host;
}

/** Host adapter of the running process; cached at module level and re-evaluated when `/reload` re-imports. */
export function detectHost(): Host {
	return hostFor(process.platform);
}
