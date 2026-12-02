import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadLayeredConfig } from "@yandy0725/pi-shared/config";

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

const DEFAULT_CONFIG: CodingToolsConfig = {
	ast_grep_search: true,
	ast_grep_replace: true,
	lsp_symbols: true,
	lsp_hover: true,
	lsp_navigate: true,
};

let cachedConfig: CodingToolsConfig | null = null;
let cachedCwd: string | null = null;

/** 只接受对象形状；逐字段 `??` 合并与默认值填充在 loadConfig 里完成。 */
function sanitize(raw: unknown): Partial<CodingToolsConfig> {
	return raw && typeof raw === "object" ? (raw as Partial<CodingToolsConfig>) : {};
}

/** 逐字段合并（项目优先），保持 `project ?? global` 语义。 */
function mergeConfig(
	global: Partial<CodingToolsConfig>,
	project: Partial<CodingToolsConfig>,
): Partial<CodingToolsConfig> {
	return {
		ast_grep_search: project.ast_grep_search ?? global.ast_grep_search,
		ast_grep_replace: project.ast_grep_replace ?? global.ast_grep_replace,
		lsp_symbols: project.lsp_symbols ?? global.lsp_symbols,
		lsp_hover: project.lsp_hover ?? global.lsp_hover,
		lsp_navigate: project.lsp_navigate ?? global.lsp_navigate,
		lsp: project.lsp ?? global.lsp,
	};
}

export function loadConfig(cwd: string): CodingToolsConfig {
	if (cachedConfig && cachedCwd === cwd) return cachedConfig;

	const merged = loadLayeredConfig<CodingToolsConfig>({
		agentDir: getAgentDir(),
		cwd,
		configDirName: CONFIG_DIR_NAME,
		filename: "coding-tools.json",
		sanitize,
		merge: mergeConfig,
	});

	cachedConfig = {
		ast_grep_search: merged.ast_grep_search ?? DEFAULT_CONFIG.ast_grep_search,
		ast_grep_replace: merged.ast_grep_replace ?? DEFAULT_CONFIG.ast_grep_replace,
		lsp_symbols: merged.lsp_symbols ?? DEFAULT_CONFIG.lsp_symbols,
		lsp_hover: merged.lsp_hover ?? DEFAULT_CONFIG.lsp_hover,
		lsp_navigate: merged.lsp_navigate ?? DEFAULT_CONFIG.lsp_navigate,
		lsp: merged.lsp ?? DEFAULT_CONFIG.lsp,
	};
	cachedCwd = cwd;
	return cachedConfig;
}
