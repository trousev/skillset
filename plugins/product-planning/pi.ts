import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPluginSkills } from "../../pi/skills.ts";

const pluginRoot = dirname(fileURLToPath(import.meta.url));

export default function (pi: ExtensionAPI) {
  registerPluginSkills(pi, "product-planning", pluginRoot);
}
