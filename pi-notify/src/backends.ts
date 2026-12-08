import type { NotifyBackend } from "./config.js";
import type { DesktopNotification } from "./notifier.js";

/** A notification backend: what to launch, which platforms default to it, and how its argv is built. */
export interface NotifyBackendDef {
	readonly kind: NotifyBackend;
	readonly command: string;
	/** Platforms this backend is the default for. */
	readonly platforms: readonly NodeJS.Platform[];
	argv(request: DesktopNotification, context: { windowsScriptPath: string }): string[];
}

const notifySendBackend: NotifyBackendDef = {
	kind: "notify-send",
	command: "notify-send",
	platforms: ["linux", "darwin"],
	argv: (request) => ["-a", "pi", "-u", request.urgency, request.title, request.body],
};

const windowsToastBackend: NotifyBackendDef = {
	kind: "windows-toast",
	command: "powershell.exe",
	platforms: ["win32"],
	argv: (request, context) => [
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		context.windowsScriptPath,
		"-Title",
		request.title,
		"-Body",
		request.body,
		"-Urgency",
		request.urgency,
	],
};

/** Every built-in backend; the order is also the fallback order. */
export const NOTIFY_BACKENDS: readonly NotifyBackendDef[] = [notifySendBackend, windowsToastBackend];

/** Default backend for a platform: the first one listing it, else the first built-in. */
export function defaultBackendFor(platform: NodeJS.Platform): NotifyBackendDef {
	return NOTIFY_BACKENDS.find((backend) => backend.platforms.includes(platform)) ?? NOTIFY_BACKENDS[0];
}

/** A user-supplied command: title and body only, no backend-specific flags. */
export function customNotifyBackend(command: string): NotifyBackendDef {
	return {
		kind: "custom",
		command,
		platforms: [],
		argv: (request) => [request.title, request.body],
	};
}
