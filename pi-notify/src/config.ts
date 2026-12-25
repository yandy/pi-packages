import { detectHost } from "@yandy0725/pi-shared/host";
import {
	asBoolean,
	asFiniteNumber,
	asNonEmptyString,
	sanitizeFields,
	settingsSection,
} from "@yandy0725/pi-shared/settings";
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
const DEFAULT_URGENCY_DONE = "critical";

interface NotifySettings {
	enabled: boolean;
	minDurationMs: number;
	urgencyDone: string;
	command: string;
}

export function loadConfig(settings: unknown, platform: NodeJS.Platform = detectHost().platform): NotifyConfig {
	const parsed = sanitizeFields<NotifySettings>(settingsSection(settings, "pi-notify"), {
		enabled: asBoolean,
		minDurationMs: (value) => asFiniteNumber(value, { min: 0 }),
		urgencyDone: asNonEmptyString,
		command: asNonEmptyString,
	});
	const backend = parsed.command ? customNotifyBackend(parsed.command) : defaultBackendFor(platform);
	return {
		enabled: parsed.enabled ?? true,
		backend: backend.kind,
		minDurationMs: parsed.minDurationMs ?? DEFAULT_MIN_DURATION_MS,
		urgencyDone: parsed.urgencyDone ?? DEFAULT_URGENCY_DONE,
		command: backend.command,
	};
}
