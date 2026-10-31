// Agent Bridge — the board tool's registry entry (DEL-21, v0.7.0 brief
// v070-board-autostart, defect 5). The board tool's id and version must come
// from registry/tools.json (the v0.6.8 registry), never a hard-coded literal
// in doorbell.js. `installWorkspaceTools` in integrations.js already treats
// registry/tools.json as the pin catalogue (third-party tools are pinned by
// version there); this reads the same file for the board entry.
const fs = require("node:fs");

/**
 * The board tool entry { id, version } from a registry/tools.json file, or
 * null when the file is missing, unreadable, or holds no board tool (the
 * integrations entry is identified by its `bundle` naming the backlog board
 * bundle). Never guesses: a missing registry means no board autostart.
 */
function boardToolFromRegistry(registryFile, bundleId = "backlog-md") {
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  } catch {
    return null;
  }
  const tools = Array.isArray(reg?.tools) ? reg.tools : [];
  const tool = tools.find((t) => t && typeof t === "object" && t.bundle === bundleId);
  if (!tool || typeof tool.id !== "string" || typeof tool.version !== "string") return null;
  return { id: tool.id, version: tool.version };
}

module.exports = { boardToolFromRegistry };
