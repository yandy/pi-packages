import { asRecord, asString, sanitizeFields, settingsSection } from "@yandy0725/pi-shared/settings";

export interface WebToolsConfig {
	websearch?: {
		provider?: string;
	};
	webfetch?: {
		provider?: string;
	};
}

interface ProviderSection {
	provider?: string;
}

function readProviderSection(raw: unknown): ProviderSection {
	return sanitizeFields<ProviderSection>(asRecord(raw), { provider: asString });
}

/** Extract this package's settings from the host-merged global/project snapshot. */
export function loadConfig(settings: unknown): WebToolsConfig {
	const namespace = asRecord(settingsSection(settings, "pi-web-tools"));
	if (!namespace) return {};

	const websearch = readProviderSection(namespace.websearch);
	const webfetch = readProviderSection(namespace.webfetch);

	return {
		...(websearch.provider !== undefined ? { websearch } : {}),
		...(webfetch.provider !== undefined ? { webfetch } : {}),
	};
}

const VALID_PROVIDERS: Record<"websearch" | "webfetch", readonly string[]> = {
	websearch: ["exa", "deepseek", "aliyun"],
	webfetch: ["local", "deepseek"],
};

export function resolveProvider(
	tool: "websearch" | "webfetch",
	paramValue: string | undefined,
	config: WebToolsConfig,
): { provider?: string; error?: string } {
	if (paramValue !== undefined) return { provider: paramValue };
	const configured = config[tool]?.provider;
	if (configured === undefined) return {};
	const valid = VALID_PROVIDERS[tool];
	if (!valid.includes(configured)) {
		return {
			error: `Invalid provider "${configured}" for ${tool} in extensionSettings.pi-web-tools.${tool}.provider. Expected one of: ${valid.join(", ")}`,
		};
	}
	return { provider: configured };
}
