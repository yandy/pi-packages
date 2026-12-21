/** Configuration warnings are buffered until a later session UI can display them. */
export type ConfigWarningSink = (message: string) => void;

const pendingWarnings: string[] = [];
let warningSink: ConfigWarningSink | null = null;

/** Runtime UI state is private to this extension, including across module reloads. */
const UI_SEEN_KEY = Symbol.for("@yandy0725/pi-sandbox-mxc:ui-seen");

function processFlags(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

export function processHasUI(): boolean {
	return processFlags()[UI_SEEN_KEY] === true;
}

export function markProcessHasUI(): void {
	processFlags()[UI_SEEN_KEY] = true;
}

/** Deliver immediately when possible; otherwise retain the warning without throwing. */
export function reportConfigWarning(message: string): void {
	if (warningSink !== null) {
		try {
			warningSink(message);
			return;
		} catch {
			// A stale UI context must not break configuration loading or discard the warning.
		}
	}
	pendingWarnings.push(message);
}

/** Install or remove the delivery sink. Installing one flushes the current buffer in order. */
export function setConfigWarningSink(next: ConfigWarningSink | null): void {
	warningSink = next;
	if (next === null) return;
	for (const message of pendingWarnings.splice(0)) reportConfigWarning(message);
}

export function takeConfigWarnings(): string[] {
	return pendingWarnings.splice(0);
}

/** Test-only reset for the buffer, delivery sink, and process-wide UI marker. */
export function resetConfigWarningStateForTests(): void {
	pendingWarnings.length = 0;
	warningSink = null;
	delete processFlags()[UI_SEEN_KEY];
}
