import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { detectHost } from "@yandy0725/pi-shared/host";
import { NOTIFY_REQUEST, type NotifyRequest, parseNotifyRequest } from "@yandy0725/pi-shared/notify-contract";
import { loadConfig, type NotifyConfig } from "./config.js";
import { createNotifier, type Notifier } from "./notifier.js";
import { extractSummary, formatDuration, instanceContext, instanceName, withContext } from "./summary.js";

const ACTIVE_AGENT_RE = /<active_agent\s+name="[^"]+"\s*\/>/;

/**
 * Message type pi reports for a turn started by an extension event rather than by the user. Kept as
 * a named constant because the generic layer must not compare against the value spelled out:
 * "custom" is also a notification backend kind.
 */
const AUTOMATIC_TURN = "custom";

const RUNTIME_NOT_INITIALIZED_PREFIX = "Extension runtime not initialized";

/** The host exposes action methods during loading, but calls to them throw until runtime binding. */
function isRuntimeNotInitialized(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	return message?.startsWith(RUNTIME_NOT_INITIALIZED_PREFIX) ?? false;
}

type DeliveryRequest = Omit<NotifyRequest, "urgency"> & { urgency?: string };

export default function (
	pi: ExtensionAPI,
	deps?: {
		createNotifier?: typeof createNotifier;
		now?: () => number;
		pid?: number;
		platform?: NodeJS.Platform;
	},
): void {
	const now = deps?.now ?? Date.now;
	const pid = deps?.pid ?? process.pid;
	const platform = deps?.platform ?? detectHost().platform;
	const makeNotifier = deps?.createNotifier ?? createNotifier;
	// Factory execution predates runtime binding, so start from defaults and load the host
	// snapshot on session_start or the first event that can read it.
	let config: NotifyConfig = loadConfig(undefined, platform);
	let settingsLoaded = false;
	let notifier: Notifier | undefined;
	let enabled = config.enabled;
	let runStartedAt: number | undefined;
	let activeAgentSession: boolean | undefined;
	let runOrigin: "user" | "custom" | undefined;
	let currentCtx: ExtensionContext | undefined;
	let sessionClosed = false;

	const applyConfig = (next: NotifyConfig): void => {
		config = next;
		notifier = undefined;
		enabled = next.enabled;
	};

	/** Retry once per early event until the host settings action becomes available. */
	const loadAvailableSettings = (): void => {
		if (settingsLoaded) return;
		let settings: unknown;
		try {
			settings = pi.getSettings();
		} catch (error) {
			if (isRuntimeNotInitialized(error)) return;
			throw error;
		}
		// Keep parsing outside the try: malformed settings fall back field-by-field and must not
		// be mistaken for the unavailable-runtime error.
		applyConfig(loadConfig(settings, platform));
		settingsLoaded = true;
	};

	const getSessionName = (): string | undefined => {
		try {
			return pi.getSessionName?.();
		} catch (error) {
			if (isRuntimeNotInitialized(error)) return undefined;
			throw error;
		}
	};

	const isActiveAgentSession = (ctx: ExtensionContext): boolean => {
		activeAgentSession ??= ACTIVE_AGENT_RE.test(ctx.getSystemPrompt());
		return activeAgentSession;
	};

	const ensure = (ctx: ExtensionContext | undefined) => {
		if (notifier) return;
		notifier = makeNotifier({
			command: config.command,
			backend: config.backend,
			onError: (message) => ctx?.ui.notify(message, "warning"),
		});
	};

	const deliver = (request: DeliveryRequest, eventCtx?: ExtensionContext): void => {
		if (sessionClosed) return;
		if (!enabled) return;
		const ctx = eventCtx ?? currentCtx;
		ensure(ctx);
		const sessionName = getSessionName();
		const cwd = ctx?.cwd ?? process.cwd();
		notifier?.notify({
			title: `${instanceName(sessionName, cwd)} · ${request.title}`,
			body: withContext(request.body ?? "", instanceContext(sessionName, cwd, pid)),
			urgency: request.urgency ?? "normal",
		});
	};

	pi.events.on(NOTIFY_REQUEST, (data) => {
		const request = parseNotifyRequest(data);
		if (!request || sessionClosed) return;
		loadAvailableSettings();
		deliver(request);
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionClosed = false;
		currentCtx = ctx;
		activeAgentSession = ACTIVE_AGENT_RE.test(ctx.getSystemPrompt());
		runOrigin = undefined;
		applyConfig(loadConfig(pi.getSettings(), platform));
		settingsLoaded = true;
		runStartedAt = undefined;
	});

	pi.on("before_agent_start", async (event, _ctx) => {
		runOrigin = event.messageType;
	});

	pi.on("session_shutdown", async () => {
		sessionClosed = true;
		currentCtx = undefined;
	});

	pi.on("agent_start", async (_event, _ctx) => {
		runStartedAt ??= now();
	});

	pi.on("agent_settled", async (event, ctx) => {
		const duration = runStartedAt === undefined ? 0 : now() - runStartedAt;
		const automaticRun = runOrigin === AUTOMATIC_TURN;
		runStartedAt = undefined;
		runOrigin = undefined;
		if (automaticRun || isActiveAgentSession(ctx)) return;
		if (event.aborted) return;
		loadAvailableSettings();
		if (duration < config.minDurationMs) return;
		deliver(
			{
				title: `Finished · ${formatDuration(duration)}`,
				body: extractSummary(ctx.sessionManager.getEntries()),
				urgency: config.urgencyDone,
			},
			ctx,
		);
	});

	pi.registerCommand("notify", {
		description: "Toggle desktop notifications for this pi instance",
		handler: async (_args, ctx) => {
			loadAvailableSettings();
			ensure(ctx);
			enabled = !enabled;
			ctx.ui.notify(`Notifications ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});
}
