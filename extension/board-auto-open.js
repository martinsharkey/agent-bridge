// Agent Bridge — in-IDE board auto-open (DEL-21, design section 7).
//
// v0.6.6 (brief: v066-bob-integration-fixes, PR #68 review):
// - the Backlog.md CLI is found through the workspace's profile registry
//   entry (.workspace-profile.json workspace_tools, pinned to its version),
//   never a fixed tools/backlog/... path;
// - no workspace code runs unless the workspace is trusted;
// - the probe retries after the server starts (a freshly spawned server
//   needs a moment before it answers).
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
const YAML = require("yaml");

// v0.7.0 (brief v070-board-autostart, defects 1+2): the readiness window and
// the per-session opened flag. The flag lives in this closure only (memory),
// never in workspaceState, so a window reload — which keeps workspaceState —
// opens the board again: once per window session, not once ever.
const PROBE_DELAY_MS = 500;
const PROBE_WINDOW_MS = 30_000;

/**
 * Build the auto-open controller.
 *
 * deps:
 *   ws               workspace root
 *   config           { get(key, default) } — the agentBridge.* workspace settings
 *   workspaceState   { get(key), update(key, value) } — per-window session state
 *   probe            { isBoardUp(url) } — is our board answering on the port?
 *   startServer(cmd, args) — start `backlog browser --no-open`; { ok, error?, child? }
 *   hasSimpleBrowser bool
 *   showInBrowser(url)  — simpleBrowser.show
 *   openExternal(url)   — only ever on an explicit user click
 *   notify(message, action?) — one editor notification
 *   boardUrl()       — the board URL from the workspace config's default_port
 *   readPortThroughCli() — async () => port|null; reads the port through the
 *                     pinned CLI's own `config get defaultPort`
 *                     (ADVANCED-CONFIG.md:10,33); optional, and preferred
 *                     over the YAML read when it returns a port
 *   backlogTool      { id, version } — the profile's registry entry for the
 *                     board tool, pinned (e.g. backlog.md 1.55.3); optional,
 *                     and required only to start the server
 *   isWorkspaceTrusted() — must be true before any workspace code runs
 *   log(text)        — output-channel line
 */
function makeBoardAutoOpen(deps) {
  const { ws, config, workspaceState, probe, startServer, hasSimpleBrowser, showInBrowser, openExternal, notify, boardUrl, readPortThroughCli, backlogTool, isWorkspaceTrusted, log } = deps;

  // Defect 2: in-memory, per window session. workspaceState persists across
  // reloads and restarts, which made "opened" a once-ever flag; a fresh
  // controller (a reload) must open the board again.
  let openedThisSession = false;

  /**
   * The board port. The pinned CLI's own `config get defaultPort` is preferred
   * (ADVANCED-CONFIG.md:10 "Get specific config: `backlog config get
   * <key>`", :33 `defaultPort`, :68 reading a key back), when a
   * readPortThroughCli reader is injected; the YAML read of backlog/config.yml
   * (default_port, 6420 default) stays as the fallback for when the CLI
   * cannot run.
   */
  async function boardPort() {
    if (readPortThroughCli) {
      try {
        const port = await readPortThroughCli();
        if (Number.isInteger(port) && port > 0) return port;
      } catch { /* fall through to the YAML read */ }
    }
    return defaultPort();
  }

  /** Read default_port from the workspace's backlog/config.yml, 6420 default. */
  function defaultPort() {
    try {
      const parsed = YAML.parse(fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8"));
      const port = Number(parsed?.default_port);
      return Number.isInteger(port) && port > 0 ? port : 6420;
    } catch { return 6420; }
  }

  function url() { return boardUrl ? boardUrl() : `http://127.0.0.1:${defaultPort()}/`; }

  /**
   * The board CLI through the workspace's own profile registry entry
   * (.workspace-profile.json workspace_tools: [{ id, version, path }] —
   * docs/workspace-structure.md B2), pinned to the entry's version. A fixed
   * tools/backlog/... path is never assumed. Returns null when the profile
   * declares no board tool or its CLI is not installed.
   */
  function boardCli() {
    if (!backlogTool?.id) return null;
    let entries;
    try {
      entries = JSON.parse(fs.readFileSync(path.join(ws, ".workspace-profile.json"), "utf8")).workspace_tools ?? [];
    } catch { return null; }
    const entry = entries.find((t) => (typeof t === "string" ? t : t?.id) === backlogTool.id);
    if (!entry) return null;
    const dir = typeof entry === "string" ? "tools/" + backlogTool.id : (entry.path ?? "tools/" + backlogTool.id);
    const cli = path.join(ws, dir, "node_modules", backlogTool.id, "cli.js");
    return fs.existsSync(cli) ? cli : null;
  }

  /**
   * The probe with retries (defect 1): poll until the server answers, for up
   * to about PROBE_WINDOW_MS (a slow start measured at 0.5–3 s, longer on
   * Windows — the old 6 tries 500 ms apart gave up too early and the board
   * never opened).
   */
  async function probeUp(u, windowMs = PROBE_WINDOW_MS, delayMs = PROBE_DELAY_MS) {
    const deadline = Date.now() + windowMs;
    for (;;) {
      if (await probe.isBoardUp(u)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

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
   * Start the pinned board server (when allowed). Returns true when the board
   * ends up answering.
   */
  async function startIfAllowed(u) {
    const autoStart = config.get("agentBridge.board.autoStart", true);
    if (!autoStart) { log("board not running; autoStart off"); return false; }
    // Workspace trust: no workspace code runs in an untrusted workspace.
    if (isWorkspaceTrusted && !isWorkspaceTrusted()) { log("board not started: workspace is not trusted"); return false; }
    const cli = boardCli();
    if (!cli) { log("board CLI not found in the workspace's profile entry (workspace_tools)"); return false; }
    const port = await boardPort();
    const r = await startServer("node", [cli, "browser", "--no-open", "--port", String(port)]);
    if (!r || !r.ok) { log(`board server failed to start: ${r && r.error ? r.error : "unknown"}`); return false; }
    return await probeUp(u);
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
      const u = url();
      let up = await probe.isBoardUp(u);
      if (!up) {
        up = await startIfAllowed(u);
        if (!up) { log(`board server started but is not answering on ${u}`); return; }
      }
      if (!autoOpen) { log(`board running at ${u}; autoOpen off`); return; }
      // Once per window session (memory, defect 2): never duplicate a tab,
      // and a reload — a fresh controller — opens the board again.
      if (openedThisSession) return;
      openedThisSession = true;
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
    if (!up) up = await startIfAllowed(u);
    if (!up) { notify(`The delivery board is not running on ${u}.`); return; }
    await open();
  }

  return { ensure, openNow, open, defaultPort, boardPort, boardCli };
}

module.exports = { makeBoardAutoOpen };
