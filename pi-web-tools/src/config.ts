import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadLayeredConfig } from "@yandy0725/pi-shared/config";

export interface WebToolsConfig {
	websearch?: {
		provider?: string;
	};
	webfetch?: {
		provider?: string;
	};
}

let cachedConfig: WebToolsConfig | null = null;
let cachedCwd: string | null = null;

/** 只接受对象形状；段内合并交给 mergeConfigs。 */
function sanitize(raw: unknown): WebToolsConfig {
	return raw && typeof raw === "object" ? (raw as WebToolsConfig) : {};
}

function mergeConfigs(base: WebToolsConfig, override: WebToolsConfig): WebToolsConfig {
	const merged: WebToolsConfig = {};
	for (const section of ["websearch", "webfetch"] as const) {
		if (base[section] || override[section]) {
			merged[section] = {
				...base[section],
				...override[section],
			};
		}
	}
	return merged;
}

export function loadConfig(cwd: string): WebToolsConfig {
	if (cachedConfig && cachedCwd === cwd) return cachedConfig;

	cachedConfig = loadLayeredConfig<WebToolsConfig>({
		agentDir: getAgentDir(),
		cwd,
		configDirName: CONFIG_DIR_NAME,
		filename: "web-tools.json",
		sanitize,
		merge: mergeConfigs,
	});
	cachedCwd = cwd;
	return cachedConfig;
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
			error: `Invalid provider "${configured}" for ${tool} in web-tools.json. Expected one of: ${valid.join(", ")}`,
		};
	}
	return { provider: configured };
}
