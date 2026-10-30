// Agent Bridge — in-IDE board auto-open (DEL-21, design section 7).
//
// On first install of the Backlog.md bundle, and whenever the workspace starts
// with the backlog MCP server configured, the extension:
//   - starts `backlog browser --no-open` with the workspace's pinned CLI when
//     nothing listens on the configured port (never choosing another port);
//   - then opens the board once per window session through simpleBrowser.show,
//     never duplicating a tab;
//   - falls back to one notification with a link when simpleBrowser is missing;
//     the system browser is never opened unasked.
//
// Workspace settings (default on): agentBridge.board.autoOpen (opening) and
// agentBridge.board.autoStart (starting the server). The manual command
// ("Agent Bridge: Open board") always works.
//
// Every dependency is injected, so the tests run without an editor, a server
// or a network (test/board-auto-open.test.ts, as bob-wake.test.ts does).

const fs = require("node:fs");
const path = require("node:path");

const OPENED_KEY = "board.openedThisSession";

/**
 * Build the auto-open controller.
 *
 * deps:
 *   ws               workspace root
 *   config           { get(key, default) } — the agentBridge.* workspace settings
 *   workspaceState   { get(key), update(key, value) } — per-window session state
 *   probe            { isBoardUp(url) } — is our board answering on the port?
 *   startServer(cmd, args) — start `backlog browser --no-open`; { ok, error? }
 *   hasSimpleBrowser bool
 *   showInBrowser(url)  — simpleBrowser.show
 *   openExternal(url)   — only ever on an explicit user click
 *   notify(message, action?) — one editor notification
 *   boardUrl()       — the board URL from the workspace config's default_port
 *   log(text)        — output-channel line
 */
function makeBoardAutoOpen(deps) {
  const { ws, config, workspaceState, probe, startServer, hasSimpleBrowser, showInBrowser, openExternal, notify, boardUrl, log } = deps;

  /** Read default_port from the workspace's backlog/config.yml, 6420 default. */
  function defaultPort() {
    try {
      const text = fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8");
      const m = /^default_port:\s*(\d+)\s*$/m.exec(text);
      return m ? Number(m[1]) : 6420;
    } catch { return 6420; }
  }

  function url() { return boardUrl ? boardUrl() : `http://127.0.0.1:${defaultPort()}/`; }

  /** Open the board in the built-in browser, or notify with a link. */
  async function open() {
    const u = url();
    if (hasSimpleBrowser) {
      await showInBrowser(u);
      return;
    }
    // Fallback: one notification with a link. The system browser opens only
    // when the owner clicks; never unasked.
    notify(`Delivery board is running at ${u}`, "Open");
  }

  /**
   * The auto path. `when`: { firstInstall, mcpConfigured } — design section 7,
   * (a) first run when the install check bootstraps backlog/, (b) the
   * workspace starts with the backlog MCP server configured.
   */
  async function ensure(when = { firstInstall: false, mcpConfigured: true }) {
    try {
      if (!when.firstInstall && !when.mcpConfigured) return;
      const autoOpen = config.get("agentBridge.board.autoOpen", true);
      const autoStart = config.get("agentBridge.board.autoStart", true);
      const u = url();
      let up = await probe.isBoardUp(u);
      if (!up) {
        if (!autoStart) { log(`board not running; autoStart off`); return; }
        // The workspace's pinned CLI, cwd the workspace root.
        const cli = path.join(ws, "tools", "backlog", "node_modules", "backlog.md", "cli.js");
        const port = defaultPort();
        const r = await startServer("node", [cli, "browser", "--no-open", "--port", String(port)]);
        if (!r || !r.ok) { log(`board server failed to start: ${r && r.error ? r.error : "unknown"}`); return; }
        up = await probe.isBoardUp(u);
        if (!up) { log(`board server started but is not answering on ${u}`); return; }
      }
      if (!autoOpen) { log(`board running at ${u}; autoOpen off`); return; }
      // Once per window session: never duplicate a tab.
      if (workspaceState.get(OPENED_KEY)) return;
      workspaceState.update(OPENED_KEY, true);
      await open();
      log(`board opened at ${u}`);
    } catch (e) {
      log(`board auto-open failed: ${e && e.message ? e.message : e}`);
    }
  }

  /** The manual command: always works, even with both settings off. */
  async function openNow() {
    const u = url();
    let up = await probe.isBoardUp(u);
    if (!up) {
      const cli = path.join(ws, "tools", "backlog", "node_modules", "backlog.md", "cli.js");
      const port = defaultPort();
      const r = await startServer("node", [cli, "browser", "--no-open", "--port", String(port)]);
      if (r && r.ok) up = await probe.isBoardUp(u);
    }
    if (!up) { notify(`The delivery board is not running on ${u}.`); return; }
    await open();
  }

  return { ensure, openNow, open, defaultPort };
}

module.exports = { makeBoardAutoOpen };
