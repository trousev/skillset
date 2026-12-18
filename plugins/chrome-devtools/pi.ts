import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pluginEnv } from "../../pi/config.ts";
import { registerPluginSkills } from "../../pi/skills.ts";

const pluginRoot = dirname(fileURLToPath(import.meta.url));

export default function (pi: ExtensionAPI) {
  if (!registerPluginSkills(pi, "chrome-devtools", pluginRoot)) return;
  pi.registerMcpServer("chrome-devtools", {
    command: "python3",
    args: [join(pluginRoot, "scripts", "launch.py")],
    env: pluginEnv("chrome-devtools"),
    description: "Local Chrome/Chromium DevTools browser automation",
  });
}
