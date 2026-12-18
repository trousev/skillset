import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "./config.ts";

export function registerPluginSkills(pi: ExtensionAPI, plugin: string, pluginRoot: string): boolean {
  if (!isPluginEnabled(plugin)) return false;
  pi.on("resources_discover", () => ({ skillPaths: [join(pluginRoot, "skills")] }));
  return true;
}
