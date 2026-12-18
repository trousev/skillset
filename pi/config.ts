import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface ConfigField {
  key: string;
  label: string;
  placeholder?: string;
  env?: string;
}

export const PLUGIN_CONFIG_FIELDS: Record<string, ConfigField[]> = {
  "chrome-devtools": [
    { key: "browser", label: "Browser executable path", placeholder: "auto-detect", env: "CHROME_DEVTOOLS_BROWSER" },
    { key: "userDataDir", label: "Browser profile directory", placeholder: "$HOME/chrome-devtools-mcp-profile", env: "CHROME_DEVTOOLS_USER_DATA_DIR" },
    { key: "headless", label: "Headless override (1 or 0, blank = state file)", placeholder: "1", env: "CHROME_DEVTOOLS_HEADLESS" },
    { key: "mcpVersion", label: "chrome-devtools-mcp version", placeholder: "1.9.0", env: "CHROME_DEVTOOLS_MCP_VERSION" },
  ],
};

export interface SkillsetConfig {
  enabled: string[];
  statusline: boolean;
  plugins: Record<string, Record<string, string>>;
}

function configPath(): string {
  return join(getAgentDir(), "skillset.json");
}

export function readConfig(): SkillsetConfig {
  const path = configPath();
  if (!existsSync(path)) return { enabled: [], statusline: false, plugins: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return {
      enabled: Array.isArray(parsed?.enabled) ? parsed.enabled.filter((name: unknown): name is string => typeof name === "string") : [],
      statusline: parsed?.statusline === true,
      plugins: parsed && typeof parsed.plugins === "object" && parsed.plugins ? parsed.plugins : {},
    };
  } catch {
    return { enabled: [], statusline: false, plugins: {} };
  }
}

export function writeConfig(config: SkillsetConfig): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

export function enabledPlugins(): Set<string> {
  return new Set(readConfig().enabled);
}

export function isPluginEnabled(plugin: string): boolean {
  return enabledPlugins().has(plugin);
}

export function setEnabledPlugins(names: string[]): void {
  const config = readConfig();
  config.enabled = [...new Set(names)].sort();
  writeConfig(config);
}

export function isStatuslineEnabled(): boolean {
  return readConfig().statusline;
}

export function setStatuslineEnabled(enabled: boolean): void {
  const config = readConfig();
  config.statusline = enabled;
  writeConfig(config);
}

export function readPluginConfig(plugin: string): Record<string, string> {
  return readConfig().plugins[plugin] ?? {};
}

export function writePluginConfig(plugin: string, values: Record<string, string>): void {
  const config = readConfig();
  if (Object.keys(values).length === 0) {
    delete config.plugins[plugin];
  } else {
    config.plugins[plugin] = values;
  }
  writeConfig(config);
}

export function pluginEnv(plugin: string): Record<string, string> {
  const values = readPluginConfig(plugin);
  const env: Record<string, string> = {};
  for (const field of PLUGIN_CONFIG_FIELDS[plugin] ?? []) {
    const value = values[field.key];
    if (field.env && value) env[field.env] = value;
  }
  return env;
}
