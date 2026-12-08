import { detectHost } from "@yandy0725/pi-shared/host";
import { customNotifyBackend, defaultBackendFor } from "./backends.js";

export type NotifyBackend = "notify-send" | "windows-toast" | "custom";

export interface NotifyConfig {
	enabled: boolean;
	backend: NotifyBackend;
	minDurationMs: number;
	urgencyDone: string;
	command: string;
}

const DEFAULT_MIN_DURATION_MS = 10000;

export function loadConfig(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = detectHost().platform,
): NotifyConfig {
	const rawMin = env.PI_NOTIFY_MIN_DURATION_MS;
	const parsed = rawMin === undefined || rawMin === "" ? Number.NaN : Number(rawMin);
	const customCommand = env.PI_NOTIFY_COMMAND;
	const backend = customCommand ? customNotifyBackend(customCommand) : defaultBackendFor(platform);
	return {
		enabled: env.PI_NOTIFY?.toLowerCase() !== "0" && env.PI_NOTIFY?.toLowerCase() !== "false",
		backend: backend.kind,
		minDurationMs: Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MIN_DURATION_MS,
		urgencyDone: env.PI_NOTIFY_URGENCY_DONE || "normal",
		command: backend.command,
	};
}
