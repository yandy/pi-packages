import { asBoolean, asRecord, asStringArray, sanitizeFields, settingsSection } from "@yandy0725/pi-shared/settings";
import { BUILTIN_SERVERS } from "./lsp/servers";

const BUILTIN_SERVER_IDS = new Set(BUILTIN_SERVERS.map((server) => server.id));

export interface ServerOverride {
	command?: string[];
	disabled?: boolean;
}

export interface LspConfig {
	disabled?: boolean;
	servers?: Record<string, ServerOverride>;
}

export interface CodingToolsConfig {
	ast_grep_search: boolean;
	ast_grep_replace: boolean;
	lsp_symbols: boolean;
	lsp_hover: boolean;
	lsp_navigate: boolean;
	lsp?: LspConfig;
}

function parseServerOverride(value: unknown): ServerOverride | undefined {
	const override = sanitizeFields<ServerOverride>(value, {
		command: asStringArray,
		disabled: asBoolean,
	});
	if (override.command === undefined && override.disabled === undefined) return undefined;
	return override;
}

function parseLsp(value: unknown): LspConfig | undefined {
	const raw = asRecord(value);
	if (!raw) return undefined;

	const disabled = asBoolean(raw.disabled);
	const rawServers = asRecord(raw.servers);
	const servers: Record<string, ServerOverride> = {};
	if (rawServers) {
		for (const [id, entry] of Object.entries(rawServers)) {
			if (!BUILTIN_SERVER_IDS.has(id)) continue;
			const override = parseServerOverride(entry);
			if (override) servers[id] = override;
		}
	}

	const hasServers = Object.keys(servers).length > 0;
	if (disabled === undefined && !hasServers) return undefined;

	return {
		...(disabled !== undefined ? { disabled } : {}),
		...(hasServers ? { servers } : {}),
	};
}

/** Extract this package's settings from the host-merged global/project snapshot. */
export function resolveConfig(settings: unknown): CodingToolsConfig {
	const parsed = sanitizeFields<CodingToolsConfig>(settingsSection(settings, "pi-coding-tools"), {
		ast_grep_search: asBoolean,
		ast_grep_replace: asBoolean,
		lsp_symbols: asBoolean,
		lsp_hover: asBoolean,
		lsp_navigate: asBoolean,
		lsp: parseLsp,
	});

	return {
		ast_grep_search: parsed.ast_grep_search ?? true,
		ast_grep_replace: parsed.ast_grep_replace ?? true,
		lsp_symbols: parsed.lsp_symbols ?? true,
		lsp_hover: parsed.lsp_hover ?? true,
		lsp_navigate: parsed.lsp_navigate ?? true,
		lsp: parsed.lsp,
	};
}
