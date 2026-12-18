import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  enabledPlugins,
  isPluginEnabled,
  isStatuslineEnabled,
  PLUGIN_CONFIG_FIELDS,
  readPluginConfig,
  setEnabledPlugins,
  setStatuslineEnabled,
  writePluginConfig,
} from "./pi/config.ts";
import { activatePlugins } from "./pi/plugin-activation.ts";
import { createStatusline } from "./pi/statusline.ts";
import btwPlugin from "./plugins/btw/pi.ts";
import chromeDevtoolsPlugin from "./plugins/chrome-devtools/pi.ts";
import deepinfraPlugin from "./plugins/deepinfra/pi.ts";
import productPlanningPlugin from "./plugins/product-planning/pi.ts";
import stackPlugin from "./plugins/stack/pi.ts";
import subagentsPlugin from "./plugins/subagents/pi.ts";

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGINS_DIR = join(PACKAGE_ROOT, "plugins");
const USAGE =
  "Usage: /skillset [list | update | enable [plugin...] | disable [plugin...] | config [plugin] | statusline [on|off]]";

const PLUGIN_ACTIVATORS: Record<string, (pi: ExtensionAPI) => void | Promise<void>> = {
  btw: btwPlugin,
  "chrome-devtools": chromeDevtoolsPlugin,
  deepinfra: deepinfraPlugin,
  "product-planning": productPlanningPlugin,
  stack: stackPlugin,
  subagents: subagentsPlugin,
};

interface PluginInfo {
  name: string;
  version?: string;
  description: string;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function short(text: string, max = 90): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

function isRemoteSource(source: string): boolean {
  return /^(npm:|git:|github:|https?:|ssh:)/.test(source.trim());
}

function discoverPlugins(): PluginInfo[] {
  if (!existsSync(PLUGINS_DIR)) return [];
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => {
      const dir = join(PLUGINS_DIR, entry.name);
      if (!existsSync(join(dir, "pi.ts"))) return undefined;
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf-8"));
      } catch {
        // Fall back to the directory name and no metadata.
      }
      return {
        name: typeof meta.name === "string" ? meta.name : entry.name,
        version: typeof meta.version === "string" ? meta.version : undefined,
        description: typeof meta.description === "string" ? meta.description : "",
      };
    })
    .filter((plugin): plugin is PluginInfo => plugin !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function packageContext(ctx: ExtensionCommandContext) {
  const settingsManager = SettingsManager.create(ctx.cwd, getAgentDir(), {
    projectTrusted: ctx.isProjectTrusted(),
  });
  const packageManager = new DefaultPackageManager({
    cwd: ctx.cwd,
    agentDir: getAgentDir(),
    settingsManager,
    commandOutput: "capture",
  });
  return { packageManager };
}

function findPackageEntry(packageManager: DefaultPackageManager) {
  const matches = packageManager
    .listConfiguredPackages()
    .filter((entry) => entry.installedPath && canonical(entry.installedPath) === canonical(PACKAGE_ROOT));
  return matches.find((entry) => entry.scope === "project") ?? matches[0];
}

function listPlugins(ctx: ExtensionCommandContext): void {
  const plugins = discoverPlugins();
  if (plugins.length === 0) {
    ctx.ui.notify("No skillset plugins found.", "info");
    return;
  }
  const enabled = enabledPlugins();
  const lines = plugins.map((plugin) => {
    const state = enabled.has(plugin.name) ? "on " : "off";
    const version = plugin.version ? ` v${plugin.version}` : "";
    return `[${state}] ${plugin.name}${version} — ${short(plugin.description)}`;
  });
  const enabledCount = plugins.filter((plugin) => enabled.has(plugin.name)).length;
  ctx.ui.notify(`Skillset plugins (${enabledCount}/${plugins.length} enabled):\n${lines.join("\n")}`, "info");
}

async function togglePlugins(ctx: ExtensionCommandContext, args: string[], enable: boolean): Promise<void> {
  const plugins = discoverPlugins();
  let targets: string[];

  if (args.length === 0) {
    const enabled = enabledPlugins();
    const candidates = plugins.filter((plugin) => (enable ? !enabled.has(plugin.name) : enabled.has(plugin.name)));
    if (candidates.length === 0) {
      ctx.ui.notify(enable ? "All plugins are already enabled." : "All plugins are already disabled.", "info");
      return;
    }
    if (!ctx.hasUI) {
      ctx.ui.notify(`Usage: /skillset ${enable ? "enable" : "disable"} <plugin...>`, "warning");
      return;
    }
    const choice = await ctx.ui.select(
      `${enable ? "Enable" : "Disable"} plugin:`,
      candidates.map((plugin) => `${plugin.name} — ${short(plugin.description, 60)}`),
    );
    if (!choice) return;
    targets = [choice.split(" — ")[0]];
  } else {
    const known = new Set(plugins.map((plugin) => plugin.name));
    const unknown = args.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      ctx.ui.notify(`Unknown plugin(s): ${unknown.join(", ")}`, "warning");
      return;
    }
    targets = args;
  }

  const enabled = enabledPlugins();
  for (const name of targets) {
    if (enable) enabled.add(name);
    else enabled.delete(name);
  }
  setEnabledPlugins([...enabled]);

  ctx.ui.notify(`${enable ? "Enabled" : "Disabled"}: ${targets.join(", ")}`, "info");
  await ctx.reload();
}

type MenuItem = { kind: "plugin"; plugin: PluginInfo } | { kind: "statusline" };

async function openPluginMenu(ctx: ExtensionCommandContext, statusline: ReturnType<typeof createStatusline>): Promise<void> {
  if (ctx.mode !== "tui") {
    listPlugins(ctx);
    return;
  }

  const plugins = discoverPlugins();
  const items: MenuItem[] = [...plugins.map((plugin) => ({ kind: "plugin" as const, plugin })), { kind: "statusline" }];
  const enabled = enabledPlugins();
  let statuslineOn = isStatuslineEnabled();
  let pluginsChanged = false;
  let statuslineChanged = false;

  const result = await ctx.ui.custom<{ plugins: boolean; statusline: boolean }>((tui, theme, _kb, done) => {
    let selected = 0;
    const maxVisible = 10;

    return {
      render(width: number): string[] {
        const lines: string[] = [];
        lines.push(theme.fg("accent", theme.bold("Skillset settings")));
        lines.push("");
        const start = Math.max(0, Math.min(selected - Math.floor(maxVisible / 2), items.length - maxVisible));
        const end = Math.min(items.length, start + maxVisible);
        for (let i = start; i < end; i++) {
          const item = items[i];
          const isSelected = i === selected;
          const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
          if (item.kind === "plugin") {
            const plugin = item.plugin;
            const isEnabled = enabled.has(plugin.name);
            const box = isEnabled ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
            const label = `${plugin.name}${plugin.version ? ` v${plugin.version}` : ""}`;
            const text = isSelected ? theme.bold(label) : label;
            lines.push(truncateToWidth(`${cursor}${box} ${text}`, width));
          } else {
            const box = statuslineOn ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
            const label = "statusline";
            const text = isSelected ? theme.bold(label) : label;
            lines.push(truncateToWidth(`${cursor}${box} ${text}`, width));
          }
        }
        const current = items[selected];
        const description =
          current?.kind === "statusline"
            ? "Claude-style statusline: PR/branch@repo ⋅ mentioned PRs ⋅ model@window ⋅ context ⋅ elapsed ⋅ spend ⋅ cache hit rate"
            : current?.plugin.description;
        if (description) {
          lines.push("");
          lines.push(theme.fg("dim", truncateToWidth(`  ${short(description, Math.max(20, width - 4))}`, width)));
        }
        lines.push("");
        lines.push(theme.fg("dim", "  space toggle · enter/esc close"));
        return lines;
      },
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, Key.up)) {
          selected = selected === 0 ? items.length - 1 : selected - 1;
        } else if (matchesKey(data, Key.down)) {
          selected = selected === items.length - 1 ? 0 : selected + 1;
        } else if (matchesKey(data, Key.space)) {
          const item = items[selected];
          if (item?.kind === "statusline") {
            statuslineOn = !statuslineOn;
            setStatuslineEnabled(statuslineOn);
            statuslineChanged = true;
          } else if (item?.kind === "plugin") {
            const name = item.plugin.name;
            if (enabled.has(name)) enabled.delete(name);
            else enabled.add(name);
            setEnabledPlugins([...enabled]);
            pluginsChanged = true;
          }
        } else if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
          done({ plugins: pluginsChanged, statusline: statuslineChanged });
          return;
        }
        tui.requestRender();
      },
    };
  });

  if (result?.statusline && !result.plugins) {
    if (statuslineOn) statusline.enable(ctx);
    else statusline.disable(ctx);
    ctx.ui.notify(statuslineOn ? "Statusline enabled." : "Statusline disabled.", "info");
    return;
  }
  if (result?.plugins) {
    ctx.ui.notify(`Saved plugin selection (${enabled.size}/${plugins.length} enabled).`, "info");
    await ctx.reload();
  }
}

async function configurePlugin(ctx: ExtensionCommandContext, args: string[]): Promise<void> {
  const plugins = discoverPlugins();
  const name = args[0];
  const plugin = plugins.find((candidate) => candidate.name === name);
  if (!plugin) {
    ctx.ui.notify(`Unknown plugin: ${name}`, "warning");
    return;
  }
  const fields = PLUGIN_CONFIG_FIELDS[name];
  if (!fields || fields.length === 0) {
    ctx.ui.notify(`${name} has no configuration options.`, "info");
    return;
  }

  const current = readPluginConfig(name);
  if (!ctx.hasUI) {
    const lines = fields.map((field) => {
      const value = current[field.key];
      return `${field.key}: ${value || "(not set)"}`;
    });
    ctx.ui.notify(`${name} config:\n${lines.join("\n")}`, "info");
    return;
  }

  const next: Record<string, string> = { ...current };
  for (const field of fields) {
    const existing = current[field.key];
    const prompt = `${field.label}${existing ? ` [current: ${existing}]` : ""} (blank = keep, - = clear)`;
    const raw = await ctx.ui.input(prompt, field.placeholder ?? "");
    if (raw === undefined) {
      ctx.ui.notify("Configuration cancelled.", "info");
      return;
    }
    const value = raw.trim();
    if (value === "") continue;
    if (value === "-") delete next[field.key];
    else next[field.key] = value;
  }

  writePluginConfig(name, next);
  ctx.ui.notify(`Saved configuration for ${name}.`, "info");
  await ctx.reload();
}

async function updatePackage(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const { packageManager } = packageContext(ctx);
  const entry = findPackageEntry(packageManager);

  if (entry && isRemoteSource(entry.source)) {
    try {
      await packageManager.update(entry.source);
    } catch (error) {
      ctx.ui.notify(`Update failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    ctx.ui.notify(`Updated ${entry.source}.`, "info");
  } else {
    const result = await pi.exec("git", ["pull", "--ff-only"], { cwd: PACKAGE_ROOT });
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      ctx.ui.notify(`Update failed: ${detail || `exit code ${result.code}`}`, "error");
      return;
    }
    const output = result.stdout.trim();
    if (/Already up[ -]to[ -]date/i.test(output)) {
      ctx.ui.notify("Already up to date.", "info");
      return;
    }
    ctx.ui.notify(output || "Updated.", "info");
  }

  await ctx.reload();
}

export default async function skillsetManager(pi: ExtensionAPI) {
  const activations = discoverPlugins()
    .filter((plugin) => isPluginEnabled(plugin.name))
    .flatMap((plugin) => {
      const activate = PLUGIN_ACTIVATORS[plugin.name];
      return activate ? [{ name: plugin.name, activate: () => activate(pi) }] : [];
    });

  // Start every enabled plugin before registering manager handlers. Sync/light
  // plugins finish inline, async ones run in parallel, and failures are isolated
  // and reported instead of rejecting the whole extension.
  const activation = activatePlugins(activations);

  const statusline = createStatusline(pi);
  pi.on("session_start", async (_event, ctx) => {
    if (isStatuslineEnabled()) statusline.enable(ctx);
  });
  pi.on("session_shutdown", async () => {
    statusline.stop();
  });
  pi.on("turn_start", async (_event, ctx) => {
    if (isStatuslineEnabled()) statusline.refresh(ctx);
  });
  pi.on("turn_end", async (_event, ctx) => {
    if (isStatuslineEnabled()) statusline.refresh(ctx);
  });
  pi.on("input", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event.text);
  });
  pi.on("message_end", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event.message);
  });
  pi.on("tool_result", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event);
  });
  pi.on("tool_execution_start", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event.args);
  });
  pi.on("tool_execution_end", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event.result);
  });
  pi.on("user_bash", async (event) => {
    if (isStatuslineEnabled()) statusline.observe(event.command);
  });
  pi.on("agent_start", async () => {
    if (isStatuslineEnabled()) statusline.agentStart();
  });
  pi.on("agent_settled", async () => {
    if (isStatuslineEnabled()) statusline.agentSettled();
  });

  pi.registerCommand("skillset", {
    description: "Manage skillset plugins and statusline: list, update, enable, disable, config, statusline",
    getArgumentCompletions: (prefix) => {
      const [action, pluginName, ...rest] = prefix.trimStart().split(/\s+/);
      if (rest.length > 0) return null;
      const actions = ["list", "update", "enable", "disable", "config", "statusline"];
      if (pluginName === undefined) {
        const matches = actions.filter((candidate) => candidate.startsWith(action ?? ""));
        return matches.length > 0
          ? matches.map((candidate) => ({ value: `${candidate} `, label: candidate }))
          : null;
      }
      if (action === "statusline") {
        const options = ["on", "off"].filter((candidate) => candidate.startsWith(pluginName));
        return options.length > 0
          ? options.map((candidate) => ({ value: `statusline ${candidate}`, label: candidate }))
          : null;
      }
      if (!["enable", "disable", "config"].includes(action ?? "")) return null;
      const names = discoverPlugins()
        .map((plugin) => plugin.name)
        .filter((candidate) => candidate.startsWith(pluginName));
      return names.length > 0
        ? names.map((candidate) => ({ value: `${action} ${candidate}`, label: candidate }))
        : null;
    },
    handler: async (args, ctx) => {
      const [subcommand, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      switch (subcommand) {
        case undefined:
          await openPluginMenu(ctx, statusline);
          return;
        case "list":
          listPlugins(ctx);
          return;
        case "update":
          await updatePackage(pi, ctx);
          return;
        case "enable":
          await togglePlugins(ctx, rest, true);
          return;
        case "disable":
          await togglePlugins(ctx, rest, false);
          return;
        case "config":
          if (rest.length === 0) await openPluginMenu(ctx, statusline);
          else await configurePlugin(ctx, rest);
          return;
        case "statusline": {
          const arg = rest[0];
          if (arg && arg !== "on" && arg !== "off") {
            ctx.ui.notify("Usage: /skillset statusline [on|off]", "warning");
            return;
          }
          const enable = arg === "on" ? true : arg === "off" ? false : !isStatuslineEnabled();
          setStatuslineEnabled(enable);
          if (enable) statusline.enable(ctx);
          else statusline.disable(ctx);
          ctx.ui.notify(enable ? "Statusline enabled." : "Statusline disabled.", "info");
          return;
        }
        default:
          ctx.ui.notify(`Unknown subcommand: ${subcommand}\n${USAGE}`, "warning");
          return;
      }
    },
  });

  // Pi commits extension registrations only after the factory resolves, so wait
  // for async activators (for example provider discovery) before returning.
  await activation;
}
