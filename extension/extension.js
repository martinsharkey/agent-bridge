// Agent Bridge — per-window doorbell between the workspace agent-bridge mailbox
// (<workspace>/.agent-bridge) and the roo-family agent extensions running in
// the same window.
//
// Grounding:
// - Activation on window start: "onStartupFinished" — VS Code docs, api/references/activation-events.
// - Extension<T>.exports / extensions.getExtension / workspace.workspaceFolders /
//   window.createOutputChannel / commands.registerCommand — @types/vscode.
// - roo-family API (activate() return value): startNewTask({configuration,text}) → taskId,
//   sendMessage(text), getCurrentTaskStack(), events message/taskActive/taskIdle/
//   taskInteractive/taskCompleted/taskAborted — observed in Zoo Code 3.91 (docs/zoo-api-observed.md).
// - Mailbox: ./mailbox.mjs, a copy of server/build/mailbox.js made by `npm run setup` (ESM, loaded with import();
//   .mjs so Node treats it as ESM whatever its version; this package itself is CommonJS).
// - Host adapters: ./hosts.mjs (copy of server/build/hosts.js) + ./registry.json — part R.
//   Which extensions to drive, their seats and their config files all come from
//   hosts/registry.json merged with the workspace policy's `hosts` entries; a new
//   compatible agent needs only a registry or policy entry, not a change here.
//
// Behaviour: on start, announces "bridge up" to all agents for every matched
// host; then for each message sent directly to a host's seat (oldest first, one
// at a time per host, only while that host's agent is idle) starts a task with
// the message text, and writes the completion result back as a reply. A
// broadcast is never a task: it is marked read and logged, because a broadcast
// is information for every seat, not a request.
//
// The agent is not told by its host which seat it holds or which model it is,
// so the doorbell tells it: the seat record carries the product (the
// extension's displayName), the application (vscode.env.appName) and the model
// read from the agent's own settings (getConfiguration), and every task opens
// with that identity and the rule that it acts only as itself. A follow-up
// question is forwarded to the sender; the sender's reply is passed back in.

const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let timer;
let beatTimer; // #45: heartbeat timer, independent of the tick loop
// #45: how often each doorbell beats; seats missing several of their own beats show as stale.
const BEAT_MS = Number(process.env.AGENT_BRIDGE_BEAT_MS || 5000);
let updaterRef; // the self-updater, stopped by deactivate()
let out;
/** Per-doorbell cleanups (e.g. the delegation abort-hold timer), run by deactivate(). */
const doorbellDisposers = [];
// #55: owner-level events already raised as editor notifications this life.
// Keyed by event kind + identity so each event notifies once, never per tick.
const ownerNotified = new Set();
/** #55: which owner-level event (if any) an updater broadcast represents.
 * "another-window-updating" is a normal state (item 11), never an alert. */
function classifyUpdateBroadcast(text) {
  if (/\bUPDATE FAILED\b/.test(text)) return "update-failed";
  if (/\bDEFERRED\b/.test(text) && !/another window/i.test(text)) return "update-deferred";
  if (/\bwaiting-idle\b/i.test(text)) return "update-waiting";
  return null;
}

/** #55: one editor notification per owner-level event, with one action each.
 * Grounded in corpora/vendor/vscode/vscode-api.d.ts.md:11288-11306
 * (showInformationMessage(message, ...items) -> Thenable<item|undefined> on
 * dismissal) and the showWarningMessage overloads at :11311+. */
function notifyOwner(kind, text, action, command) {
  const key = `${kind}:${text}`;
  if (ownerNotified.has(key)) return;
  ownerNotified.add(key);
  try {
    const warn = kind === "update-failed" || kind === "update-deferred" || kind === "update-waiting" || kind === "seat-stale";
    const show = warn ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    Promise.resolve(show(text, action)).then((pick) => {
      if (pick === action && command) { try { vscode.commands.executeCommand(command); } catch {} }
    }).catch(() => {});
  } catch {}
}

async function activate(context) {
  out = vscode.window.createOutputChannel("Agent Bridge");
  // #45: say which build activated, where, so "extension not active in this
  // window" can be told apart from "tick stopped".
  try {
    const own = require("./package.json");
    out.appendLine(`[${new Date().toISOString()}] agent-bridge ${own.version} activating in ${(vscode.env && vscode.env.appName) || "editor"} ${vscode.version || ""}`.trim());
  } catch {}

  const mb = await import(pathToFileURL(path.join(__dirname, "mailbox.mjs")).href);
  const hostsMod = await import(pathToFileURL(path.join(__dirname, "hosts.mjs")).href);

  // --- which hosts exist, from the registry + workspace policy (part R) -----
  // The shipped registry (extension/registry.json, copied from hosts/registry.json)
  // plus any `hosts` entries in the workspace's .agent-bridge/policy.json.
  const folders = vscode.workspace.workspaceFolders ?? [];
  const folderPaths = folders.map((f) => f.uri.fsPath);
  const policyFor = (ws) => {
    const pr = mb.loadPolicy(ws);
    return pr.error ? undefined : pr.policy;
  };
  const registryFor = (ws) => hostsMod.mergeHosts(hostsMod.loadRegistry(__dirname), policyFor(ws)?.hosts);

  // --- workspace detection (#57): rank the open folders rather than take the
  // first one holding any `.agent-bridge/`. This host's own config naming
  // agent-bridge wins, then the init marker, then any host's config; a tie at
  // the best rank attaches to nothing, and a never-initialised mailbox is a
  // stray that is reported, never attached to.
  const ownHostIds = hostsMod.loadRegistry(__dirname).hosts.filter((h) => h.api === "roo-family").map((h) => h.id);
  const choice = mb.chooseWorkspace(folderPaths, registryFor, ownHostIds);
  const warnOwner = (text) => {
    out.appendLine(text);
    try { vscode.window.showWarningMessage(text); } catch {}
  };
  for (const stray of choice.strays) {
    warnOwner(`Agent Bridge: ${path.join(stray, ".agent-bridge")} was never initialised (no init marker and no host config naming agent-bridge); it is ignored. Remove it, or run \`agent-bridge init\` in ${stray} if that folder should be a bridge workspace.`);
  }
  if (choice.ambiguous.length) {
    const text = `Agent Bridge: ambiguous workspace: ${choice.ambiguous.join(" and ")} are each configured for agent-bridge, so this window attaches to none of them. Remove the agent-bridge entry from all but one, or open them in separate windows.`;
    warnOwner(text);
    for (const tied of choice.ambiguous) {
      try { mb.sendMessage(tied, "bridge", "*", text, { subject: "workspace-ambiguous" }); } catch {}
    }
    startUpdater(context, { doorbells: [], mb, attachNote: text });
    return;
  }
  const ws = choice.chosen;
  if (!ws) {
    const text = "agent-bridge not configured in any workspace folder (no init marker and no registered host config); idle. Run `agent-bridge init` to enable.";
    out.appendLine(text);
    startUpdater(context, { doorbells: [], mb, attachNote: text });
    return;
  }
  if (folderPaths.length > 1) out.appendLine(`workspace: ${ws} (rank ${choice.rank} of ${folderPaths.length} open folders)`);

  // --- C (#32): self-heal on activation, on the workspace #57 chose ----------
  // A recorded host (init.json `hosts`, else policy.json `initHosts`) whose
  // config is missing or lacks the agent-bridge entry is restored through the
  // same merge the CLI's init uses; BRIDGE HEALED names what was restored.
  let healRoot = ws;
  const serverEntryFor = (host) => {
    // Same shape the CLI writes. v0.6.8 (#53): one copy per workspace — the
    // entry points into <ws>/.agent-bridge/runtime/<version>/ through the
    // host's own workspace variable (${workspaceFolder} for roo/vscode/bob;
    // ${CLAUDE_PROJECT_DIR:-.} for claude-code, mcp.md:119,123). The runtime
    // version is the extension's own (this code ships inside it).
    let version = null;
    try { version = require("./package.json").version; } catch { /* dev tree */ }
    const runtimeDir = version ? `.agent-bridge/runtime/${version}` : null;
    const wsVar = host.mcpConfig.workspaceVar ?? "${CLAUDE_PROJECT_DIR:-.}";
    const server = runtimeDir ? `${wsVar}/${runtimeDir}/server/build/index.js` : null;
    const entry = { command: "node", args: server ? [server] : [] };
    if (host.mcpConfig.workspaceVar) entry.args.push("--workspace", host.mcpConfig.workspaceVar);
    if (host.mcpConfig.format === "roo") entry.timeout = 3600;
    if (host.mcpConfig.alwaysAllowKey) entry[host.mcpConfig.alwaysAllowKey] = hostsMod.toolsList();
    const section = host.mcpConfig.format === "vscode" ? "servers" : "mcpServers";
    return { file: host.mcpConfig.path, section, entry };
  };
  const mergeConfig = (file, section, name, entry) => {
    const abs = path.join(healRoot, ...file.split("/"));
    let data = {};
    try { data = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { /* absent */ }
    data[section] ??= {};
    data[section][name] = entry;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(data, null, 2) + "\n");
  };
  const healed = [];
  try {
    const ids = mb.recordedHosts(ws) ?? [];
    const reg = registryFor(ws);
    for (const id of ids) {
      const host = reg.hosts.find((h) => h.id === id);
      if (!host) continue;
      const abs = path.join(ws, ...host.mcpConfig.path.split("/"));
      let cfg;
      try { cfg = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { cfg = undefined; }
      if (cfg && (cfg.servers ?? cfg.mcpServers ?? {})["agent-bridge"]) continue;
      const { file, section, entry } = serverEntryFor(host);
      mergeConfig(file, section, "agent-bridge", entry);
      healed.push(file);
    }
  } catch (e) {
    out.appendLine(`self-heal failed: ${e && e.message ? e.message : e}`);
    try { mb.sendMessage(ws, "agent-bridge", "*", `DOORBELL IDLE: self-heal failed: ${e && e.message ? e.message : e}`, { subject: "doorbell-idle" }); } catch {}
  }
  if (healed.length > 0) {
    out.appendLine(`self-heal: restored agent-bridge entries in ${ws}: ${healed.join(", ")}`);
    try { mb.sendMessage(ws, "agent-bridge", "*", `BRIDGE HEALED ${healed.join(", ")}`, { subject: "bridge-healed" }); } catch {}
  }
  const registry = registryFor(ws);
  const policy = policyFor(ws);
  const BRIDGE_TOOLS = hostsMod.toolsList();

  // --- DEL-21: Backlog.md board auto-open (design section 7) ----------------
  // On first install of the backlog-md bundle and whenever the workspace
  // starts with the backlog MCP server configured, start the pinned
  // `backlog browser --no-open` if nothing listens, then open the board once
  // per window in the built-in browser. Workspace settings switch it off.
  try {
    const boardOpen = require("./board-auto-open.js");
    const { spawn } = require("node:child_process");
    const http = require("node:http");
    const boardCfg = vscode.workspace.getConfiguration("agentBridge");
    const urlOf = () => {
      try {
        const YAML = require("yaml");
        const parsed = YAML.parse(fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8"));
        const port = Number(parsed?.default_port);
        return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 6420}/`;
      } catch { return "http://127.0.0.1:6420/"; }
    };
    // The workspace starts with the backlog MCP server configured: any
    // workspace-level MCP config naming it counts. The extension never
    // needs to see the MCP process itself (design section 7).
    const readMcpConfigured = (root) => {
      const files = [".vscode/mcp.json", ".bob/mcp.json", ".cursor/mcp.json", ".roo/mcp.json"];
      for (const f of files) {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(root, ...f.split("/")), "utf8"));
          if ((cfg.mcpServers ?? cfg.servers ?? {}).backlog) return true;
        } catch { /* absent or not JSON */ }
      }
      return false;
    };
    const boardCtl = boardOpen.makeBoardAutoOpen({
      ws,
      config: boardCfg,
      workspaceState: context.workspaceState,
      probe: {
        // Detection: the page must answer AND look like our board. The
        // /api/config endpoint is observed, not documented, so the shape is
        // kept tolerant (any 127.0.0.1 page answering with board content).
        isBoardUp: (url) => new Promise((resolve) => {
          try {
            const req = http.get(url, { timeout: 1500 }, (res) => {
              let body = "";
              res.on("data", (c) => { body += c; if (body.length > 65536) res.destroy(); });
              res.on("end", () => resolve(Boolean(body && /backlog/i.test(body))));
              res.on("error", () => resolve(false));
            });
            req.on("error", () => resolve(false));
            req.on("timeout", () => { req.destroy(); resolve(false); });
          } catch { resolve(false); }
        }),
      },
      startServer: (cmd, args) => new Promise((resolve) => {
        try {
          const child = spawn(cmd, args, { cwd: ws, stdio: "ignore" });
          doorbellDisposers.push(() => { try { child.kill(); } catch {} });
          resolve({ ok: true });
        } catch (e) { resolve({ ok: false, error: String(e && e.message ? e.message : e) }); }
      }),
      hasSimpleBrowser: (() => {
        try { return vscode.extensions.all.some((e) => String(e.id).toLowerCase() === "vscode.simple-browser"); } catch { return false; }
      })(),
      // v0.6.6: the board tool's registry entry, pinned to the version the
      // workspace's profile declares; and workspace trust — no workspace code
      // runs in an untrusted workspace.
      backlogTool: { id: "backlog.md", version: "1.55.3" },
      isWorkspaceTrusted: () => {
        try { return typeof vscode.workspace.isTrusted === "boolean" ? vscode.workspace.isTrusted : true; } catch { return true; }
      },
      showInBrowser: async (url) => { await vscode.commands.executeCommand("simpleBrowser.show", url, { preserveFocus: true }); },
      openExternal: async (url) => { await vscode.env.openExternal(vscode.Uri.parse(url)); },
      notify: (message, action) => {
        try {
          vscode.window.showInformationMessage(message, ...(action ? [action] : [])).then((pick) => {
            if (pick === "Open") vscode.env.openExternal(vscode.Uri.parse(urlOf()));
          }, () => {});
        } catch {}
      },
      boardUrl: urlOf,
      log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
    });
    context.subscriptions.push(
      vscode.commands.registerCommand("agentBridge.openBoard", () => boardCtl.openNow()),
    );
    // The board bundle's install check (design section 13). v0.6.6 (the
    // owner's decision of 2026-10-30): the backlog-md bundle is OPT-IN per
    // workspace — it installs only when .workspace-profile.json lists it
    // (workspace_tools: ["backlog.md"]); a file the owner deleted stays
    // deleted. First run is when this check bootstraps backlog/ for the
    // first time (section 7). Held loosening notifications reach the owner.
    let firstInstall = false;
    try {
      const integMod = require("./integrations.js");
      const bdir = integMod.pickBundle(path.join(__dirname, "integrations"), "backlog-md", null);
      if (bdir) {
        const stateFile = path.join(ws, ".agent-bridge", "integrations", "backlog-md.json");
        const known = fs.existsSync(stateFile);
        const r = integMod.installBundle({
          ws, bundleDir: bdir, host: "backlog-md",
          notify: (n) => { try { vscode.window.showInformationMessage(n.message); } catch {} },
        });
        firstInstall = !known && r.changed.length > 0;
        for (const a of r.actions) if (a.result !== "up-to-date") out.appendLine(`integration backlog-md: ${a.item} ${a.result}`);
      }
    } catch (e) { out.appendLine(`backlog-md bundle install failed: ${e && e.message ? e.message : e}`); }
    boardCtl.ensure({ firstInstall, mcpConfigured: readMcpConfigured(ws) }).catch(() => {});
  } catch (e) {
    out.appendLine(`board auto-open not started: ${e && e.message ? e.message : e}`);
  }

  // --- bob-api hosts (IBM Bob IDE): own adapter, see ./bob-wake.js ---------
  // Started before the roo-family search so a window with only Bob still gets
  // a doorbell for the bob seat.
  for (const host of registry.hosts.filter((h) => h.api === "bob-api" && h.wake)) {
    try { startBobDoorbell(host, { ws, mb, policy, out }); } catch (e) {
      out.appendLine(`bob doorbell for ${host.id} not started: ${e && e.message ? e.message : e}`);
    }
  }

  // --- find every installed roo-family extension the registry knows ----------
  // The real guard is the API probe below; the registry match just avoids
  // activating every extension in the host to find the right ones.
  const hasTaskApi = (exports) =>
    exports &&
      typeof exports.startNewTask === "function" &&
      typeof exports.on === "function";

  const rooEntries = registry.hosts.filter((h) => h.api === "roo-family");
  const knownIds = rooEntries.flatMap((h) => h.match.extensionIds ?? []);
  // Fallback probe pattern, derived from the registry (ids, seats, extension
  // names) so an unnamed fork of a known family is still found — no product
  // name is written here.
  const tokens = new Set();
  for (const h of rooEntries) {
    tokens.add(h.id);
    tokens.add(h.defaultSeat);
    for (const id of h.match.extensionIds ?? []) tokens.add(id.split(".")[1] ?? id);
  }
  const probeRe = new RegExp([...tokens].map((t) => t.replace(/[^a-z0-9]/gi, "\\$&")).join("|"), "i");

  const candidates = [];
  for (const id of knownIds) {
    const ext = vscode.extensions.getExtension(id);
    if (!ext) continue;
    const entry = rooEntries.find((h) => (h.match.extensionIds ?? []).includes(id));
    candidates.push({ ext, id, entry });
  }
  // Fallback: scan installed extensions that look like a known family by id.
  // VS Code extension ids are case-insensitive (getExtension matches either
  // case) and extensions.all reports the publisher's casing, so compare
  // lower-cased: one installed extension must never become two doorbells.
  for (const ext of vscode.extensions.all) {
    if (candidates.some((c) => c.id.toLowerCase() === String(ext.id).toLowerCase())) continue;
    if (!ext.id || !probeRe.test(ext.id)) continue;
    candidates.push({ ext, id: ext.id, entry: undefined });
  }

  const matched = [];
  for (const { ext, id, entry } of candidates) {
    try {
      const api = ext.isActive ? ext.exports : await ext.activate();
      if (!hasTaskApi(api)) continue;
      // The registry entry for this extension id, else the first entry whose
      // client family matches — an unregistered fork still gets a doorbell.
      const host =
        entry ??
        rooEntries.find((h) => (h.match.extensionIds ?? []).some((known) => known.split(".")[1] === id.split(".")[1])) ??
        rooEntries[0];
      if (!host) continue;
      // Guard: one seat's inbox is polled by at most one doorbell per window,
      // otherwise two doorbells could start the same request twice.
      const clash = matched.find((m) => m.host.defaultSeat === host.defaultSeat);
      if (clash) {
        out.appendLine(`skipping ${id}: seat ${host.defaultSeat} already has a doorbell (${clash.id}) in this window`);
        continue;
      }
      matched.push({ ext, id, api, host });
    } catch { /* extension would not activate; skip */ }
  }

  if (matched.length === 0) {
    out.appendLine(
      "No roo-family agent extension found. Known from the registry: " +
        knownIds.join(", ") + `. Add the agent's entry to hosts/registry.json or the workspace policy (see README "Adding a compatible agent").`
    );
    startUpdater(context, { ws, doorbells: [], mb, attachNote: "no agent extension with a task API found in this window" });
    return;
  }
  for (const m of matched) out.appendLine(`Using agent extension: ${m.id} (host ${m.host.id}, seat ${m.host.defaultSeat})`);

  // --- one doorbell per matched host; two forks installed -> two seats -------
  const doorbells = matched.map((m) => makeDoorbell(m, { ws, mb, hostsMod, policy, BRIDGE_TOOLS }));

  // --- alwaysAllow repair, per host config (the host rewrites its config and
  // has been observed to drop bridge tools from alwaysAllow; without them every
  // bridge call stops at an approval click). Restore them whenever they go missing.
  function ensureAlwaysAllow(host) {
    try {
      const file = path.join(ws, ...host.mcpConfig.path.split("/"));
      const key = host.mcpConfig.alwaysAllowKey;
      if (!key) return [];
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      const entry = (cfg?.servers ?? cfg?.mcpServers ?? {})["agent-bridge"];
      if (!entry) return [];
      const allow = Array.isArray(entry[key]) ? entry[key] : [];
      const missing = BRIDGE_TOOLS.filter((t) => !allow.includes(t));
      if (missing.length === 0) return [];
      entry[key] = [...allow, ...missing];
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
      return missing;
    } catch (e) {
      out.appendLine(`alwaysAllow check failed: ${e && e.message ? e.message : e}`);
      return [];
    }
  }

  function makeDoorbell({ ext, id, api, host }, shared) {
    const { ws, mb } = shared;
    const SEAT = host.defaultSeat; // the seat this host's doorbell answers as

    // --- Who this agent is, for the seat record and every task ---
    const pkg = ext.packageJSON || {};
    const product = pkg.displayName || id;
    const productId = pkg.version ? `${id} ${pkg.version}` : id;
    const ide = (vscode.env && vscode.env.appName) || undefined;
    // Read through the editor's own extension API, the strongest evidence of
    // what the agent is.
    let identity = {
      host: id,
      product,
      productId,
      productVia: "host-api",
      ...(ide ? { ide } : {}),
      ...(vscode.version ? { ideVersion: vscode.version } : {}),
      evidence: {
        osUser: require("node:os").userInfo().username,
        hostname: require("node:os").hostname(),
        ...(ext.extensionPath ? { extensionPath: ext.extensionPath } : {}),
      },
    };
    let identityAt = 0;
    function refreshIdentity() {
      if (Date.now() - identityAt < 10000) return identity;
      identityAt = Date.now();
      const model = detectModel(api);
      identity = { ...identity, ...(model ? { llm: model, llmSource: "detected" } : {}) };
      return identity;
    }
    const seatInfo = () => mb.listAgents(ws).find((a) => a.name === SEAT) || { name: SEAT, ...identity };
    const youAre = () => `${mb.describeSeat(seatInfo())} ${mb.seatRule(SEAT)}`;

    // --- In-flight persistence (survives a window reload) ---
    // Whenever `current` gets a taskId, the request is written to
    // <workspace>/.agent-bridge/inflight-<seat>.json so a restarted extension
    // can restore it and still reply when the task finishes. Deleted in finish()
    // and when starting the task fails. A delegated request also records the
    // child task id (#27), so a reload during delegation keeps waiting.
    const inflightFile = path.join(ws, ".agent-bridge", `inflight-${SEAT}.json`);
    function saveInflight() {
      if (!current || !current.taskId) return;
      try {
        // #57: the doorbell is attached only to an initialised mailbox, so the
        // folder exists; it is never created here.
        fs.writeFileSync(inflightFile, JSON.stringify({
          msgId: current.msg.id,
          from: current.msg.from,
          taskId: current.taskId,
          ...(current.childTaskId ? { childTaskId: current.childTaskId } : {}),
          startedAt: current.lastAt ?? Date.now(),
        }));
      } catch (e) {
        out.appendLine(`inflight save failed: ${e && e.message ? e.message : e}`);
      }
    }
    function clearInflight() {
      try { fs.unlinkSync(inflightFile); } catch {}
    }

    // --- agent state tracking ---
    // "idle" only once observed idle; at activation an open task means wait (never evict).
    let state = "unknown";
    const stackEmpty = () => {
      try { return (api.getCurrentTaskStack() ?? []).length === 0; } catch { return false; }
    };
    let current = null; // { msg, taskId, childTaskId, result, question }
    const lastText = new Map(); // taskId -> latest completion_result text
    // The task currently being tracked: the parent, or the child while a
    // delegation (#27) is running. Approval waits and questions on the child
    // must still reach the requester.
    const isTracked = (taskId) =>
      current && (taskId === current.taskId || (current.childTaskId && taskId === current.childTaskId));
    api.on("taskActive", (taskId) => {
      state = "busy";
      if (current && taskId === current.taskId) {
        // #29: the task going active again means the host answered the ask
        // itself (auto-approved command): nothing is pending any more.
        if (current.pendingApproval) {
          current.pendingApproval = null;
          current.approvalSince = null;
          recordPendingApproval();
        }
        current.waitingSince = null;
        current.approvalNotified = false;
        // Task 4: the host task started for the bridge request.
        jr("step", { task: current.msg.id, text: `${product} task ${taskId} started` });
      }
    });
    for (const ev of ["taskIdle", "taskInteractive", "taskCompleted", "taskAborted", "taskResumable"]) {
      api.on(ev, () => (state = "idle"));
    }

    // --- #45: a task restored into the panel by a window reload ------------
    // After a reload the host restores its last task into the panel, so the
    // stack is non-empty and no idle event fires. Whether that task is live is
    // decided from the host's own signals, never a fixed timeout: any event for
    // it since this doorbell activated means live; otherwise its history record
    // (getTaskHistoryItem, Zoo API O7) shows when it was last active, and a
    // last-active time before activation means it is not running.
    const activatedAt = Date.now();
    const seenSince = new Set(); // task ids with any host event since activation
    for (const ev of ["taskActive", "taskInteractive", "taskIdle", "taskCompleted", "taskAborted", "taskResumable", "taskDelegated", "taskDelegationCompleted", "taskDelegationResumed"]) {
      api.on(ev, (taskId) => { if (taskId) seenSince.add(taskId); });
    }
    api.on("message", (e) => { if (e && e.taskId) seenSince.add(e.taskId); });
    // Non-blocking: a host call that never answers must not stall the tick, so
    // the result is cached and read on later ticks.
    const idleChecks = new Map(); // taskId -> { done: boolean, idle: boolean|undefined }
    function restoredIdle(taskId) {
      if (!taskId || seenSince.has(taskId)) { idleChecks.delete(taskId); return false; }
      const known = idleChecks.get(taskId);
      if (known) return known.done ? known.idle === true : undefined;
      const entry = { done: false, idle: undefined };
      idleChecks.set(taskId, entry);
      (async () => {
        try {
          if (typeof api.getTaskHistoryItem === "function") {
            const item = await api.getTaskHistoryItem(taskId);
            const ts = item && typeof item.ts === "number" ? item.ts : undefined;
            entry.idle = ts !== undefined && ts < activatedAt && !seenSince.has(taskId);
          }
        } catch {}
        entry.done = true;
      })();
      return undefined;
    }
    const topTask = () => {
      try { const st = api.getCurrentTaskStack() ?? []; return st.length ? st[st.length - 1] : undefined; } catch { return undefined; }
    };
    function inboxState() {
      if (current) return `busy: request ${current.msg.id}${current.taskId ? ` (task ${current.taskId})` : ""}`;
      if (stackEmpty() || state === "idle") return "attached";
      const top = topTask();
      return restoredIdle(top) ? "attached" : `waiting: host task ${top ?? "?"} open`;
    }
    // #76: the in-flight request id and its age in minutes, for the heartbeat.
    // The age is read from the persisted inflight file's startedAt (the moment
    // the task started), not from this doorbell's memory: `agents` must show
    // the same age before and after a reload.
    function inflightInfo() {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(inflightFile, "utf8")); } catch { return undefined; }
      if (!saved || !saved.msgId || !saved.taskId) return undefined;
      const ageMinutes = typeof saved.startedAt === "number" ? Math.max(0, Math.round((Date.now() - saved.startedAt) / 60000)) : undefined;
      return { requestId: saved.msgId, taskId: saved.taskId, ...(ageMinutes !== undefined ? { ageMinutes } : {}) };
    }
    // v0.6.6: the pending-approval hash (sha256 of kind:detail, computed by the
    // mailbox copy), the recorded decision the issuer/lead made, and the lease
    // (one "possibly stuck" message per stall). See brief v066.
    const approvalFile = path.join(ws, ".agent-bridge", `approval-${SEAT}.json`);
    const decisionFile = path.join(ws, ".agent-bridge", `decision-${SEAT}.json`);
    function recordPendingApproval() {
      if (!current || !current.pendingApproval) { try { fs.unlinkSync(approvalFile); } catch {} return; }
      try {
        fs.writeFileSync(approvalFile, JSON.stringify({
          requestId: current.msg.id,
          kind: current.pendingApproval.kind,
          text: `${current.pendingApproval.kind}:${current.pendingApproval.detail}`,
        }));
      } catch {}
    }
    /** Apply a recorded decision: press the button only while the prompt with
     * that hash is still the one waiting; never press a command on the policy's owner-only list. */
    async function applyDecision() {
      let dec;
      try { dec = JSON.parse(fs.readFileSync(decisionFile, "utf8")); } catch { return; }
      try { fs.unlinkSync(decisionFile); } catch {}
      if (!current || !dec || dec.requestId !== current.msg.id || !current.pendingApproval) {
        log(`decision not applied: no matching pending approval for request ${dec && dec.requestId}`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: the prompt waiting now is not the one you decided (request ${dec.requestId}, hash ${String(dec.hash).slice(0, 12)}); nothing was pressed.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      const hash = String(dec.hash);
      const nowHash = mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail);
      if (hash !== nowHash) {
        log(`decision not applied: prompt changed (had ${hash.slice(0, 12)}, now ${nowHash.slice(0, 12)})`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: the prompt waiting now is not the one you decided (request ${dec.requestId}); nothing was pressed.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      const pendingText = `${current.pendingApproval.kind}:${current.pendingApproval.detail}`;
      if (mb.ownerOnly && mb.ownerOnly(pendingText, mb.ownerOnlyList(ws))) {
        log(`decision refused: owner-only command pending (${current.pendingApproval.detail.slice(0, 60)})`);
        notifyOwner("owner-only-approval", `Agent Bridge: seat ${SEAT}'s pending approval is an owner-only command and was not pressed: ${current.pendingApproval.detail}`, "Open panel", "agentBridge.status");
        return;
      }
      try {
        if (dec.decision === "approve") await api.pressPrimaryButton();
        else await api.pressSecondaryButton();
        log(`pressed ${dec.decision} for request ${dec.requestId} (by ${dec.by}, hash ${hash.slice(0, 12)})`);
        current.pendingApproval = null;
        current.approvalPressedAt = Date.now();
        current.approvalNotified = false;
        recordPendingApproval();
        try {
          mb.sendMessage(ws, SEAT, current.msg.from, `${SEAT}: your pending approval was ${dec.decision === "approve" ? "APPROVED" : "REJECTED"} by ${dec.by}${dec.reason ? ` (${dec.reason})` : ""}; the task continues.`, { subject: "approval-decided" });
        } catch {}
      } catch (e) {
        log(`pressing ${dec.decision} failed: ${e && e.message ? e.message : e}`);
      }
    }
    let lastTickError = null;
    // A task that becomes interactive is waiting for the user: an approval
    // click, a follow-up question, or (when finished) result acceptance. Start
    // the clock; tick() decides. Follows the child while delegated (#27).
    api.on("taskInteractive", (taskId) => {
      if (isTracked(taskId) && !current.waitingSince) current.waitingSince = Date.now();
    });
    // v0.7.0 Task 4 (#31): the doorbell journals the host task lifecycle
    // through the same appendJournal the server uses (the mailbox.mjs copy).
    const jr = (kind, input) => {
      try { mb.appendJournal(ws, SEAT, { kind, source: "bridge", ...input }); } catch {}
    };
    api.on("message", ({ taskId, message }) => {
      if (!current || !isTracked(taskId) || !message) return;
      // #29: a partial message is streaming output from a command the host is
      // already running — proof the ask was answered (auto-approved), never a
      // pending approval. Liveness is updated before the early return.
      if (message.partial) {
        current.lastAt = Date.now();
        if (current.pendingApproval) {
          current.pendingApproval = null;
          current.approvalSince = null;
          current.waitingSince = null;
          current.approvalNotified = false;
          recordPendingApproval();
          log(`pending approval cleared: task ${taskId} is streaming output (host answered the ask itself)`);
        }
        return;
      }
      current.lastAt = Date.now();
      // v0.6.6 lease: any new step resumes the stall clock immediately (the
      // tick would otherwise only notice on its next pass).
      current.stallNotified = false;
      // Waiting for a human approval → blocked, with the kind (Task 4).
      if (message.type === "ask" && ["tool", "command", "use_mcp_server", "browser_action_launch"].includes(message.ask)) {
        jr("blocked", { task: current.msg.id, text: `waiting for a human approval (${message.ask})`, data: { kind: message.ask } });
      }
      // #48: the exact command or question, never a truncation — the requester
      // must be able to judge the approval from the alert alone.
      const wasPending = Boolean(current.pendingApproval);
      current.pendingApproval =
        message.type === "ask" && ["tool", "command", "use_mcp_server", "browser_action_launch"].includes(message.ask)
          ? { kind: message.ask, detail: message.text ?? "" }
          : null;
      // v0.6.6 lease: the clock for an approval-wait stall starts when the
      // pending approval appears, not at the last step.
      if (current.pendingApproval && !wasPending) current.approvalSince = Date.now();
      if (!current.pendingApproval) current.approvalSince = null;
      recordPendingApproval();
      if (message.type === "say" && message.say === "completion_result") lastText.set(taskId, message.text ?? "");
      // Only the PARENT's completion_result finishes the request (#27): the
      // child's own completion_result precedes the parent being resumed.
      if (message.type === "ask" && message.ask === "completion_result" && taskId === current.taskId) finish(lastText.get(taskId) ?? "(no result text)");
      if (message.type === "ask" && message.ask === "followup" && !current.question) {
        const q = mb.sendMessage(ws, SEAT, current.msg.from, `${SEAT} (${product}) has a question about your request ${current.msg.id}:\n\n${message.text ?? ""}\n\nReply to THIS message to answer.`, {
          subject: `${SEAT}-question`,
        });
        current.question = q.id;
        log(`forwarded question ${q.id} to ${current.msg.from}`);
      }
    });

    // --- #27: delegation is not an abort ------------------------------------
    // Observed in Zoo 3.91 (corpora/vendor/zoo-code/observed/
    // delegation-events-3.91.md): delegateParentAndOpenChild disposes the
    // parent (removeClineFromStack -> abortTask -> "taskAborted") BEFORE it
    // emits "taskDelegated" at the end; and reopenParentFromDelegation aborts
    // the child before emitting "taskDelegationCompleted", then re-creates and
    // resumes the PARENT with the same id, whose completion_result is the real
    // result. So an abort that is closely followed by a delegation (parent) or
    // a delegation completion (child) is part of the delegation flow, not a
    // cancel: hold it for a grace period and cancel the hold if the matching
    // event arrives.
    const ABORT_GRACE_MS = Number(process.env.AGENT_BRIDGE_ABORT_GRACE_MS || 5000);
    let abortHold = null; // { taskId, timer }
    function clearAbortHold() {
      if (abortHold) { clearTimeout(abortHold.timer); abortHold = null; }
    }
    // deactivate() must reach this closure so no timer outlives the extension.
    doorbellDisposers.push(clearAbortHold);
    api.on("taskAborted", (taskId) => {
      if (!current) return;
      if (taskId === current.taskId && current.childTaskId) {
        log(`ignoring abort of parent ${taskId}: it delegated to child ${current.childTaskId}`);
        return;
      }
      if (!isTracked(taskId)) return;
      clearAbortHold();
      abortHold = {
        taskId,
        timer: setTimeout(() => {
          abortHold = null;
          if (current && isTracked(taskId)) {
            finish(`ABORTED: the ${product} task was cancelled before completing.`);
          }
        }, ABORT_GRACE_MS),
      };
    });
    api.on("taskDelegated", (parent, child) => {
      if (!current || parent !== current.taskId) return;
      clearAbortHold();
      current.childTaskId = child;
      saveInflight();
      // Task 4: the delegated child gets its own goal, parented to the request.
      jr("goal", { task: current.msg.id, parent: current.msg.id, refs: [child], text: `delegated subtask ${child} for this request` });
      try {
        mb.sendMessage(ws, SEAT, current.msg.from, `${product} delegated your request ${current.msg.id} to subtask ${child}; waiting for the subtask to finish and the parent to resume.`, { subject: "progress" });
        log(`request ${current.msg.id} delegated to subtask ${child}`);
      } catch (e) {
        log(`progress note failed: ${e && e.message ? e.message : e}`);
      }
    });
    api.on("taskDelegationCompleted", (parent, child) => {
      if (current && parent === current.taskId) {
        clearAbortHold();
        log(`subtask ${child} completed for request ${current.msg.id}; parent ${parent} resuming`);
      }
    });
    api.on("taskDelegationResumed", (parent, child) => {
      if (current && parent === current.taskId) log(`parent ${parent} resumed after subtask ${child}`);
    });

    function finish(text) {
      const done = current;
      current = null;
      clearInflight();
      // Task 4: the request finished (done) — or was aborted with no
      // delegation in flight (abandoned).
      if (done) {
        jr(/^ABORTED:/.test(text) ? "abandoned" : "done", { task: done.msg.id, text: text.slice(0, 500) });
      }
      // The agent may already have answered with the bridge's own `reply`
      // tool; don't answer twice.
      try {
        const already = mb.transcript(ws, 500).some((m) => m.from === SEAT && m.replyTo === done.msg.id);
        if (already) { log(`${SEAT} already replied to ${done.msg.id}; not sending a second reply`); return; }
      } catch {}
      try {
        mb.replyTo(ws, SEAT, done.msg.id, text);
        log(`replied to ${done.msg.from} for ${done.msg.id}`);
      } catch (e) {
        log(`reply failed: ${e.message}`);
      }
    }

    function log(s) {
      out.appendLine(`[${new Date().toISOString()}] [${SEAT}] ${s}`);
    }

    async function tick() {
      try {
        // #45: a request re-attached after a reload whose task the host shows
        // as not running (restored, no event since activation, last active
        // before activation) is released, never held for good.
        if (current && current.restored) {
          const ids = [current.taskId, current.childTaskId].filter(Boolean);
          if (ids.some((id) => seenSince.has(id))) current.restored = false;
          else if (ids.every((id) => restoredIdle(id) === true)) {
            const done = current;
            current = null;
            clearInflight();
            const note = `INTERRUPTED: ${product} task ${done.taskId} for your request ${done.msg.id} was not running after the window reload; it remains in ${product}'s task history. Re-send the request to run it again.`;
            try { mb.replyTo(ws, SEAT, done.msg.id, note); } catch {}
            // #55: a task the owner's agent was left holding is owner-level.
            notifyOwner("task-interrupted", `Agent Bridge: seat ${SEAT}'s task was interrupted (request ${done.msg.id} released).`, "Show seat", "agentBridge.status");
            log(`released request ${done.msg.id}: task ${done.taskId} not running after reload`);
            return;
          }
        }
        if (current) {
          // F4 (#25) + #59: the request may have been cancelled while the task
          // runs. Only the issuer or the human seat can have marked it; the
          // mailbox already sent them the one CANCELLED reply. Cancel the host
          // task only when it is still the persisted one — never the user's
          // own. A delegated request (#59) is cancelled through its child: the
          // stack top during a delegation IS the child, so the cancel applies
          // when the top is the child or the parent, cancels whatever is
          // current (the child; the parent if it resumed), and the one
          // CANCELLED reply the mailbox already sent stays the only one.
          try {
            const msgNow = mb.allMessages(ws).find((m) => m.id === current.msg.id);
            if (msgNow && msgNow.cancelled) {
              let stackNow = [];
              try { stackNow = api.getCurrentTaskStack() ?? []; } catch {}
              const ours = [current.taskId, current.childTaskId].filter(Boolean);
              const topIsOurs = current.taskId && (stackNow[0] === current.taskId || (current.childTaskId && stackNow[0] === current.childTaskId));
              if (topIsOurs) {
                try {
                  api.cancelCurrentTask();
                  log(`cancelled ${product} ${current.childTaskId && stackNow[0] === current.childTaskId ? `subtask ${current.childTaskId} (delegated from ${current.taskId})` : `task ${current.taskId}`} for cancelled request ${current.msg.id}`);
                } catch (e) {
                  log(`cancelCurrentTask failed: ${e && e.message ? e.message : e}`);
                }
                current = null;
                clearInflight();
                clearAbortHold();
                return;
              }
              if (!current.cancelNotified && !ours.some((id) => stackNow.includes(id))) {
                current.cancelNotified = true;
                try {
                  mb.sendMessage(ws, SEAT, current.msg.from, `CANCEL NOT APPLIED: ${product}'s current task is not this request (message ${current.msg.id}); the running task was left alone.`, { subject: "cancel-not-applied" });
                  log(`cancel of ${current.msg.id} not applied: current task differs`);
                } catch (e) {
                  log(`cancel-not-applied note failed: ${e && e.message ? e.message : e}`);
                }
              }
            }
          } catch {}
          // v0.6.6: apply a recorded decision before anything else; it may
          // clear the pending approval this tick would otherwise report on.
          await applyDecision();
          // The agent waiting on a human for >20 s (and not a forwarded
          // question)? Tell the requester once. (The delay is overridable for
          // tests, like AGENT_BRIDGE_ABORT_GRACE_MS.)
          const APPROVAL_NOTIFY_MS = Number(process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS || 20000);
          const since = current.waitingSince ?? (current.pendingApproval ? current.lastAt : null);
          if (since && !current.question && !current.approvalNotified && Date.now() - since > APPROVAL_NOTIFY_MS) {
            current.approvalNotified = true;
            // #48: the exact command or question travels in the alert.
            // v0.6.6: the alert also carries approvalHash, the sha256 of the
            // exact pending prompt (kind:detail), so the issuer/lead can decide
            // through the bridge and the doorbell can verify what it presses.
            const hash = current.pendingApproval ? mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail) : undefined;
            // v0.6.6: an owner-only command waiting is owner-level news in
            // itself — the bridge will never press it, whoever decides.
            if (current.pendingApproval && mb.ownerOnly && mb.ownerOnly(`${current.pendingApproval.kind}:${current.pendingApproval.detail}`, mb.ownerOnlyList(ws))) {
              notifyOwner("owner-only-approval", `Agent Bridge: seat ${SEAT} is waiting on an owner-only command the bridge will not press: ${current.pendingApproval.detail}`, "Open panel", "agentBridge.status");
            }
            const what = current.pendingApproval
              ? `a human approval click (${current.pendingApproval.kind})${current.pendingApproval.detail ? `:\n\n${current.pendingApproval.detail}` : ""}`
              : `a human action in the ${product} panel (approval or input)`;
            const decideHow = hash ? `\n\nTo decide it through the bridge (issuer or lead only): the decide tool, or \`agent-bridge decide ${current.msg.id} approve|reject ${hash} [reason]\`.` : "";
            mb.sendMessage(ws, SEAT, current.msg.from, `${product} is waiting for ${what}${decideHow}\n\n(on your request ${current.msg.id})`, { subject: `${SEAT}-approval`, ...(hash ? { approvalHash: hash } : {}) });
            // #55: an approval pending is owner-level; the owner can click it
            // in his own window. Same text as the mailbox alert, so the exact
            // command/question is here too.
            notifyOwner("approval-pending", `Agent Bridge: ${product} (seat ${SEAT}) is waiting for ${what}`, "Open panel", "agentBridge.status");
            log(`approval wait notified to ${current.msg.from}`);
          }
          // v0.6.6 lease: busy with no new step for N minutes, or waiting on an
          // approval for M minutes, sends the requester ONE "possibly stuck"
          // message per stall; the next one only after progress resumes.
          // Defaults from mb.leaseDefaults(); policy.json `lease` overrides.
          {
            const defaults = mb.leaseDefaults();
            const leasePol = (policyFor(ws) || {}).lease || {};
            const stepMs = (leasePol.stepMinutes ?? defaults.stepMinutes) * 60_000;
            const approvalMs = (leasePol.approvalMinutes ?? defaults.approvalMinutes) * 60_000;
            const stepIdleMs = Date.now() - (current.lastAt ?? Date.now());
            const approvalIdleMs = current.pendingApproval && current.approvalSince ? Date.now() - current.approvalSince : 0;
            const stalled = (!current.pendingApproval && stepIdleMs > stepMs) || (current.pendingApproval && approvalIdleMs > approvalMs);
            if (stalled && !current.question) {
              if (!current.stallNotified) {
                current.stallNotified = true;
                const why = current.pendingApproval
                  ? `still waiting for a human approval after ${Math.round(approvalIdleMs / 60000)} min`
                  : `no new step for ${Math.round(stepIdleMs / 60000)} min`;
                try {
                  mb.sendMessage(ws, SEAT, current.msg.from, `${SEAT} is possibly stuck on your request ${current.msg.id}: ${why}. If it should be moving, check on it or cancel it.`, { subject: `${SEAT}-lease` });
                  log(`lease: possibly stuck note sent for ${current.msg.id} (${why})`);
                } catch {}
              }
            } else if (!stalled) {
              // Progress resumed: the next stall may tell the requester again.
              current.stallNotified = false;
            }
          }
          // Answer to a forwarded question?
          if (current.question) {
            const ans = mb.readInbox(ws, SEAT, { ack: true, filter: (m) => m.replyTo === current.question });
            if (ans.length) {
              current.question = null;
              await api.sendMessage(ans[0].body);
              log(`passed answer from ${ans[0].from} into ${product}`);
            }
          }
          return;
        }
        // Never evict work in progress. #45: a task restored by a reload that the
        // host's own records show as not running is not work in progress.
        let setAside = null;
        if (!(stackEmpty() || state === "idle")) {
          const top = topTask();
          if (restoredIdle(top) !== true) return;
          setAside = top;
        }
        // A broadcast is information for every seat, never a task for this one.
        const broadcasts = mb.readInbox(ws, SEAT, { ack: true, filter: (m) => m.to !== SEAT });
        for (const b of broadcasts) log(`broadcast from ${b.from} noted, not a task: ${b.body.slice(0, 120)}`);
        const next = mb.readInbox(ws, SEAT, { filter: (m) => m.to === SEAT && !m.replyTo && !m.refusal })[0];
        if (!next) return;
        mb.readInbox(ws, SEAT, { ack: true, filter: (m) => m.id === next.id });
        // F7a: the worker instructions come from the workspace policy when there
        // is one (.agent-bridge/policy.json), and are exactly today's fixed text
        // when there is not. An invalid policy falls back to the same text and
        // is reported by `agent-bridge doctor`.
        const policyResult = mb.loadPolicy(ws);
        const pol = policyResult.error ? undefined : policyResult.policy;
        if (policyResult.error) log(`policy.json invalid, using default instructions: ${policyResult.error}`);
        const instructions = mb.workerInstructions(pol, SEAT);
        const where = pol && pol.workspace ? `${ws} (workspace "${pol.workspace}")` : ws;
        const text =
          `${youAre()}\n\n` +
          `This request was sent to you, ${SEAT}, by the seat ${next.from}${next.fromHandle ? ` (handle ${next.fromHandle})` : ""} via agent-bridge (message id ${next.id}). ` +
          `${next.from} is another agent, not you. ` +
          `Work in ${where}. ${instructions} ` +
          `Finish with attempt_completion containing the full result — it is delivered back automatically, ` +
          `so do NOT call the agent-bridge reply tool for this request.\n\n${next.body}`;
        const repaired = ensureAlwaysAllow(host);
        if (repaired.length) log(`restored alwaysAllow for agent-bridge tools: ${repaired.join(", ")}`);
        current = { msg: next, taskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false, waitingSince: null };
        state = "busy";
        // #62: the owner's approved command lists reach the host through the
        // task's own configuration. In Zoo 3.91, startNewTask({configuration})
        // -> createTask -> contextProxy.setValues plus the global setting, and
        // the provider (API) profile is untouched; setConfiguration would
        // re-save it (corpora/vendor/zoo-code/observed/command-policy-3.91.md).
        // Applied only when the approved lists change.
        const cmdHash = mb.commandsHash(pol);
        const appliedFile = path.join(ws, ".agent-bridge", `applied-commands-${SEAT}.json`);
        let appliedHash;
        try { appliedHash = JSON.parse(fs.readFileSync(appliedFile, "utf8")).hash; } catch {}
        const configuration = cmdHash && cmdHash !== appliedHash
          ? { allowedCommands: pol.workers.commands.allow, deniedCommands: pol.workers.commands.deny }
          : {};
        current.taskId = await api.startNewTask({ configuration, text });
        saveInflight();
        // Task 4: the start is journalled here — deterministic for every host's
        // event ordering (taskActive may precede the id assignment).
        jr("step", { task: next.id, text: `${product} task ${current.taskId} started` });
        log(`started ${product} task ${current.taskId} for ${next.from} message ${next.id}`);
        if (configuration.allowedCommands) {
          try {
            fs.writeFileSync(appliedFile, JSON.stringify({ hash: cmdHash, at: new Date().toISOString() }) + "\n");
            mb.appendAudit(ws, { event: "command-policy-applied", seat: SEAT, hash: cmdHash, allow: configuration.allowedCommands.length, deny: configuration.deniedCommands.length });
            mb.sendMessage(ws, SEAT, "*", `COMMAND POLICY APPLIED to ${SEAT} (${product}): ${configuration.allowedCommands.length} allowed, ${configuration.deniedCommands.length} denied (policy ${cmdHash.slice(0, 8)})`, { subject: "command-policy" });
            log(`applied the owner's command policy ${cmdHash.slice(0, 8)} to ${product}`);
          } catch (e) { log(`command policy record failed: ${e && e.message ? e.message : e}`); }
        }
        if (setAside) {
          idleChecks.delete(setAside);
          try {
            mb.sendMessage(ws, SEAT, next.from, `${SEAT}: a ${product} task restored from before the window reload (${setAside}) was not running and was set aside for your request ${next.id}; it remains in ${product}'s task history.`, { subject: "progress" });
          } catch {}
          log(`set aside restored task ${setAside} (not running since the reload) for message ${next.id}`);
        }
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        log(`tick error: ${msg}`);
        // #45: an error that repeats every tick is reported once, not only logged.
        if (msg !== lastTickError) {
          lastTickError = msg;
          try { mb.sendMessage(ws, SEAT, "*", `DOORBELL ERROR ${SEAT} (${product}): ${msg}`, { subject: "doorbell-error" }); } catch {}
          // #55: a task blocked by a repeating error is owner-level.
          notifyOwner("task-blocked", `Agent Bridge: seat ${SEAT} is blocked: ${msg}`, "Show seat", "agentBridge.status");
        }
        if (current && !current.taskId) {
          clearInflight();
          try { mb.replyTo(ws, SEAT, current.msg.id, `ERROR: could not start a ${product} task: ${e.message}`); } catch {}
          current = null;
        }
      }
    }

    // --- Restore an in-flight request left behind by a window reload ---
    // The extension host died mid-task; the agent (same window) kept running.
    // If the task is still open, the normal event listeners reply when it
    // completes. If the agent already finished it while the bridge was down,
    // no further events will arrive: detect it from the task history and reply
    // now.
    async function restoreInflight() {
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(inflightFile, "utf8"));
      } catch {
        return; // no in-flight request (or unreadable): nothing to restore
      }
      if (!saved || !saved.msgId || !saved.taskId) { clearInflight(); return; }
      const msg = (() => { try { return mb.allMessages(ws).find((m) => m.id === saved.msgId); } catch { return undefined; } })();
      if (!msg) {
        log(`inflight restore: message ${saved.msgId} not found in mailbox; discarding`);
        clearInflight();
        return;
      }
      // F4: a cancelled request is never re-attached or replayed.
      if (msg.cancelled) {
        log(`inflight restore: message ${saved.msgId} was cancelled; discarding`);
        clearInflight();
        return;
      }
      current = {
        msg,
        taskId: saved.taskId,
        childTaskId: saved.childTaskId ?? null,
        question: null,
        lastAt: Date.now(),
        pendingApproval: null,
        approvalNotified: true, // never nag about approvals for a task that predates this life
        waitingSince: null,
        restored: true, // #45: tick() releases it if the host shows it is not running
      };
      log(`restored in-flight request ${msg.id} (${product} task ${saved.taskId}) after reload`);

      // The task still being open (in the agent's current stack) is the common
      // case after a reload: it re-registers the surviving task. Read the stack
      // before any await, so it reflects the moment of activation.
      try {
        const stackNow = api.getCurrentTaskStack() ?? [];
        // The parent, or the child while a delegation is running (#27).
        if (stackNow.includes(saved.taskId) || (saved.childTaskId && stackNow.includes(saved.childTaskId))) return;
      } catch {}

      // Did the agent finish the task while the bridge was down? Then no events fire.
      const inHistory = async () => {
        try {
          if (typeof api.isTaskInHistory === "function") return await api.isTaskInHistory(saved.taskId);
        } catch {}
        try {
          if (typeof api.getTaskHistoryItem === "function") return (await api.getTaskHistoryItem(saved.taskId)) !== undefined;
        } catch {}
        return undefined; // cannot tell from the API
      };
      const known = await inHistory();
      // #76: the host no longer knows the task at all (not in the stack, not in
      // history). If the journal shows the seat never got into the work (no
      // agent-sourced entry for this request), the in-flight marker is stale:
      // clear it, audit the clear and tell the requester, so the queue moves
      // instead of auto-resuming work that never started. With agent work on
      // record, the v0.7.0 auto-resume below still applies.
      if (known === false) {
        let workStarted = false;
        try {
          const entries = (await import(pathToFileURL(path.join(__dirname, "journal.mjs")).href)).readJournal(ws, SEAT).entries;
          // The goal entry is written by sendMessage on delivery; the first
          // step ("${product} task <id> started") is written when the doorbell
          // actually starts the host task. Anything beyond the goal means the
          // request got into its work.
          workStarted = entries.some((e) => e.task === saved.msgId && e.kind !== "goal");
        } catch {}
        if (!workStarted) {
          current = null;
          clearInflight();
          const ageMinutes = typeof saved.startedAt === "number" ? Math.max(0, Math.round((Date.now() - saved.startedAt) / 60000)) : undefined;
          try {
            mb.appendAudit(ws, { event: "inflight-cleared-stale", seat: SEAT, pid: process.pid, messageId: saved.msgId, taskId: saved.taskId, ...(ageMinutes !== undefined ? { ageMinutes } : {}) });
          } catch {}
          try {
            mb.replyTo(ws, SEAT, msg.id, `CLEARED STALE: the in-flight marker for your request ${msg.id} (${product} task ${saved.taskId}${ageMinutes !== undefined ? `, ${ageMinutes} min old` : ""}) pointed at a host task that no longer exists, and no work was ever started on it. The marker was cleared so the queue can move; re-send the request to run it.`);
          } catch {}
          log(`cleared stale in-flight request ${msg.id} (task ${saved.taskId} gone, no agent work)`);
          return;
        }
      }
      // #45: the API cannot tell, and the task is not open in the host: nothing
      // will ever arrive for it. Free the seat and tell the requester, rather
      // than hold the seat busy for good.
      if (known === undefined) {
        const done = current;
        current = null;
        clearInflight();
        try { mb.replyTo(ws, SEAT, done.msg.id, `INTERRUPTED: ${product} task ${done.taskId} for your request ${done.msg.id} is not open after the window reload, and ${product} cannot say whether it finished. Re-send the request to run it again.`); } catch {}
        notifyOwner("task-interrupted", `Agent Bridge: seat ${SEAT}'s task was interrupted (request ${done.msg.id} released).`, "Show seat", "agentBridge.status");
        log(`released request ${done.msg.id}: task ${done.taskId} not open and its history is unknown`);
        return;
      }
      // The agent does not know the task at all (it cannot be loaded): nothing
      // will ever arrive for it either; answer rather than block the bridge
      // forever. Otherwise it knows the task and it is not open now: it
      // finished while we were down. Try to read the result text from the
      // task history record.
      let result = null;
      try {
        if (typeof api.getTaskHistoryItem === "function") {
          const item = await api.getTaskHistoryItem(saved.taskId);
          const text = item && typeof item === "object"
            ? (item.lastResult ?? item.result ?? item.completionResult ?? (typeof item.task === "string" ? null : undefined))
            : undefined;
          if (typeof text === "string" && text.trim()) result = text;
        }
      } catch {}
      if (result) {
        finish(result);
        return;
      }
      // v0.7.0 Task 6 (#31): the host task is gone and the request is
      // unfinished. Restart it ONCE from the journal's resume summary; wait
      // while the host stack is busy with the owner's own task. One RESUMED
      // note tells the requester; nothing is re-run — the new task begins
      // with the summary, not a replay.
      try {
        const resumedNote = `You were interrupted; continue from here.`;
        let summary = "";
        try {
          const read = mb.readForResume ? mb.readForResume(ws, SEAT) : { entries: [] };
          summary = mb.buildResume ? mb.buildResume(read.entries, { task: saved.msgId }) : "";
        } catch {}
        const text = `${resumedNote}\n\n${summary || `Continue the request you were working on (message ${saved.msgId}).`}`;
        // Wait for the owner's own task to leave the stack first.
        for (let i = 0; i < 300; i++) {
          const stack = api.getCurrentTaskStack() ?? [];
          if (stack.length === 0) break;
          if (stack.includes(saved.taskId) || (saved.childTaskId && stack.includes(saved.childTaskId))) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        const done = current;
        current = null;
        clearInflight();
        const newTaskId = await api.startNewTask({ text });
        try {
          mb.sendMessage(ws, SEAT, done.msg.from, `RESUMED ${done.msg.id}: the ${product} task was interrupted by a reload; a new task (${newTaskId}) continues it from the journal summary.`, { subject: "resumed" });
        } catch {}
        // The new task is tracked like a fresh request, so its completion
        // replies to the same message.
        current = { msg: done.msg, taskId: newTaskId, childTaskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false, waitingSince: null };
        state = "busy";
        saveInflight();
        log(`auto-resumed request ${done.msg.id} as task ${newTaskId} from the journal summary`);
      } catch (e) {
        log(`auto-resume failed: ${e && e.message ? e.message : e}`);
        finish(`${product} finished task ${saved.taskId} while the bridge was restarting; result is in the ${product} panel.`);
      }
    }

    return {
      seat: SEAT,
      host,
      product,
      tick,
      restoreInflight,
      // #45: the heartbeat has its own timer, independent of tick(), and says
      // how often it beats and what the inbox loop is doing.
      beat: () => {
        // #76: the heartbeat carries the in-flight request id and its age, so
        // `agents` shows what each seat holds and for how long.
        try { mb.heartbeat(ws, SEAT, { ...refreshIdentity(), beatEveryMs: BEAT_MS, inbox: inboxState(), ...(inflightInfo() ? { inflight: inflightInfo() } : {}) }); }
        catch (e) { log(`heartbeat failed: ${e && e.message ? e.message : e}`); }
      },
      inboxState,
      announce: () => {
        try { mb.heartbeat(ws, SEAT, { ...refreshIdentity(), beatEveryMs: BEAT_MS, inbox: inboxState(), ...(inflightInfo() ? { inflight: inflightInfo() } : {}) }); } catch {}
        try {
          mb.sendMessage(ws, SEAT, "*", `BRIDGE UP: ${product} (seat ${SEAT}) is reachable via agent-bridge in this workspace. Use ask/send to '${SEAT}'.`, { subject: "bridge-up" });
        } catch (e) { log(`announce failed: ${e.message}`); }
      },
      // E2: idle only when no bridge request is in flight AND the host's own
      // task stack is empty — a task the owner started himself in the panel is
      // not a bridge request but must never be interrupted by an auto-reload.
      // On any error reading the stack (stackEmpty() returns false), not idle.
      isIdle: () => !current && stackEmpty(),
    };
  }

  startUpdater(context, { ws, doorbells, mb });

  context.subscriptions.push(
    vscode.commands.registerCommand("agentBridge.status", () => {
      const agents = mb.listAgents(ws).map((a) => `${a.name} (last seen ${a.lastSeen})`).join(", ");
      const busy = doorbells.filter((d) => !d.isIdle()).map((d) => d.seat);
      vscode.window.showInformationMessage(`Agent bridge: ${busy.length ? `working: ${busy.join(", ")}` : "all doorbells idle — ready"} · agents: ${agents}`);
    }),
    { dispose: () => { clearInterval(timer); clearInterval(beatTimer); } }
  );

  for (const host of new Set(matched.map((m) => m.host))) {
    const repairedAtStart = ensureAlwaysAllow(host);
    if (repairedAtStart.length) out.appendLine(`restored alwaysAllow for agent-bridge tools in ${host.mcpConfig.path}: ${repairedAtStart.join(", ")}`);
  }

  // Restore any request orphaned by a reload before the tick loop starts.
  for (const d of doorbells) d.restoreInflight().catch((e) => out.appendLine(`[${d.seat}] inflight restore failed: ${e && e.message ? e.message : e}`));

  // Announce: the bridge (and every agent behind it) is back.
  for (const d of doorbells) d.announce();
  out.appendLine(`active for ${ws} (${doorbells.length} doorbell(s): ${doorbells.map((d) => `${d.seat} (${d.host.id})`).join(", ")})`);
  timer = setInterval(async () => {
    for (const d of doorbells) await d.tick();
  }, 1000);
  beatTimer = setInterval(() => { for (const d of doorbells) d.beat(); }, BEAT_MS);
  // #55: a seat going STALE (missing its own heartbeats) is owner-level.
  const staleTimer = setInterval(() => {
    try {
      for (const a of mb.listAgents(ws)) {
        if (a.stale) notifyOwner("seat-stale", `Agent Bridge: seat ${a.name} went STALE (missed its own heartbeats).`, "Show seat", "agentBridge.status");
      }
    } catch {}
  }, BEAT_MS * 2);
  doorbellDisposers.push(() => clearInterval(staleTimer));
}

// --- Self-updater: follow release tags on the bridge's git remote ---------
// E (v0.6.0, #30/#31 interim): the updater schedules itself with backoff after
// failures and the normal interval otherwise; it broadcasts UPDATE FAILED /
// DEFERRED / APPLIED through the mailbox; and after a successful swap it
// reloads the window without a prompt when every doorbell host is idle (the
// prompt stays behind the agentBridge.update.confirmReload setting).
// #57: started on every activation path, including a window that attaches to
// no workspace (none configured, or ambiguous): that window is the one most
// in need of a fix, and the updater is per machine, not per mailbox. With no
// mailbox it broadcasts nothing and records why in its state file.
function startUpdater(context, { ws, doorbells, mb, attachNote }) {
  const attached = Boolean(ws) && doorbells.length > 0;
  const { Updater, defaultHome, runtimeHome } = require("./updater.js");
  // v0.6.8 (#53, spec 2026-10-25 §11): the updater runs per workspace. When a
  // workspace is attached, the runtime is <ws>/.agent-bridge/runtime/<version>;
  // the extension itself (this file) is the one thing still loaded from the
  // editor's own extension dir, which the host requires per user. A window
  // attached to no workspace keeps the legacy home updater (nothing to update
  // in place until a workspace adopts the runtime; Part 2 migrates it).
  let home;
  if (ws) {
    const installed = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version; } catch { return null; }
    })();
    home = process.env.AGENT_BRIDGE_HOME || (installed ? runtimeHome(ws, installed) : defaultHome());
    if (!fs.existsSync(path.join(home, ".git"))) {
      // No runtime yet: fall back to the legacy home clone (pre-migration), so
      // the first update after upgrading still works and the migration can run.
      const legacy = defaultHome();
      if (fs.existsSync(path.join(legacy, ".git"))) home = legacy;
    }
  } else {
    home = process.env.AGENT_BRIDGE_HOME || defaultHome();
  }
  const updater = new Updater({
    home,
    log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
    isIdle: () => doorbells.every((d) => d.isIdle()),
    workspaces: () => (ws ? [ws] : []),
    ...(attachNote ? { attachNote } : {}),
    confirmReload: typeof vscode.workspace.getConfiguration === "function"
      ? vscode.workspace.getConfiguration("agentBridge").get("update.confirmReload", false)
      : false,
    installVsix: async (vsix) => {
      await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(vsix));
    },
    reload: async (version) => {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    },
    promptReload: async (version) => {
      const pick = await vscode.window.showInformationMessage(
        `Agent Bridge updated to ${version}. Reload the window to run the new extension (CLI, hooks and server are already updated).`,
        "Reload Window", "Later");
      if (pick === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
    },
    announce: (version, from) => {
      if (!attached) return;
      try {
        mb.sendMessage(ws, doorbells[0].seat, "*", `BRIDGE UPDATED: ${from} -> ${version}. Reconnect the agent-bridge MCP server to load the new server build.`, { subject: "bridge-updated" });
      } catch (e) { out.appendLine(`update announce failed: ${e.message}`); }
    },
    broadcast: (text, subject) => {
      if (!attached) { out.appendLine(`[${new Date().toISOString()}] ${text}`); return; }
      try {
        mb.sendMessage(ws, doorbells[0].seat, "*", text, { subject: subject || "update" });
      } catch (e) { out.appendLine(`update broadcast failed: ${e.message}`); }
      // #55: owner-level update outcomes also reach the owner's own window.
      // "another-window-updating" is a normal state (item 11), never an alert.
      const kind = classifyUpdateBroadcast(text);
      if (kind === "update-failed") notifyOwner(kind, `Agent Bridge: ${text}`, "Update now", "agentBridge.checkForUpdates");
      else if (kind) notifyOwner(kind, `Agent Bridge: ${text}`, kind === "update-waiting" ? "Open panel" : "Show seat", "agentBridge.status");
    },
  });
  const checkForUpdates = async (manual) => {
    const r = await updater.check();
    out.appendLine(`[${new Date().toISOString()}] update check: ${JSON.stringify(r)}`);
    if (manual) {
      const msg = { "up-to-date": `Agent Bridge is up to date (${r.current}).`, "no-releases": "No release tags found on the remote.",
        "staging-failed": `Update ${r.latest} failed its tests; staying on ${r.current}.`, "another-window-updating": "Another window is already updating.",
        "deferred-busy": `Update ${r.latest} deferred; a doorbell task is open.`, "not-a-git-install": `${home} is not a git clone; cannot self-update.`, "error": `Update check failed: ${r.error}` }[r.status];
      if (msg) vscode.window.showInformationMessage(msg);
    }
    return r;
  };
  updaterRef = updater;
  if (attachNote) updater.writeState({ result: "WARN", status: "not-attached", version: "unknown", reason: attachNote });
  updater.start({ firstDelayMs: 60 * 1000 });

  context.subscriptions.push(
    vscode.commands.registerCommand("agentBridge.checkForUpdates", () => checkForUpdates(true)),
    vscode.commands.registerCommand("agentBridge.rollback", async () => {
      const r = await updater.rollback();
      out.appendLine(`[${new Date().toISOString()}] rollback: ${JSON.stringify(r)}`);
      if (r.status !== "rolled-back") vscode.window.showInformationMessage(`Agent Bridge rollback: ${r.status}`);
    }),
    { dispose: () => { try { updaterRef?.stop(); } catch {} } }
  );
}

/**
 * The model the agent is set to use, as "<provider>/<model>", read from its
 * settings. roo-family agents keep one model field per provider (apiModelId
 * for Anthropic, openAiModelId, openRouterModelId, …), so pick the one named
 * for the active provider and fall back to apiModelId.
 */
// The bob-api doorbell: wiring of ./bob-wake.js to this editor. The agent's
// API, focus command, log location and delivery choice all come from the
// host's registry entry (`match.extensionIds`, `wake`).
async function startBobDoorbell(host, { ws, mb, policy, out }) {
  const bobWake = require("./bob-wake.js");
  const os = require("node:os");
  const ext = (host.match.extensionIds ?? []).map((id) => vscode.extensions.getExtension(id)).find(Boolean);
  if (!ext) return;
  const api = ext.isActive ? ext.exports : await ext.activate();
  if (!api || typeof api.startTask !== "function") {
    out.appendLine(`bob doorbell: ${ext.id} does not export startTask; not started`);
    return;
  }
  const wake = host.wake;
  const seat = host.defaultSeat;
  // The host's own per-process log location comes from the registry entry
  // (observed; see the entry's wakeSource). Reading it is the host's own
  // idle signal — nothing is written there.
  const logsRoot = path.join(os.homedir(), ...String(wake.logsDir).split("/"));
  const folder = (vscode.workspace.workspaceFolders ?? []).find((f) => f.uri.fsPath === ws);
  const log = (t) => out.appendLine(`[${new Date().toISOString()}] ${t}`);
  // v0.6.6 (PR #68 review): no key is ever pressed and no Accessibility
  // permission is needed — delivery is a new task in the same panel, or the
  // agent's own listener. Nothing presses approve or reject.
  mb.recordWake(ws, seat, { level: wake.delivery, status: "confirmed" });
  // The host's integration bundle (Agent Bridge mode, rules, listen skill, MCP
  // timeout). v0.6.6 (the owner's decision of 2026-10-30): OPT-IN per
  // workspace — it installs only when .workspace-profile.json lists it
  // (`bundles: ["ibm-bob"]`); a file the owner deleted stays deleted and is
  // reported (doctor WARN). The owner's own edits are never overwritten.
  const integ = require("./integrations.js");
  const bundle = integ.pickBundle(path.join(__dirname, "integrations"), host.id, ext.packageJSON?.version);
  const ensureIntegration = () => {
    if (!bundle) return;
    try {
      const r = integ.installBundle({
        ws, bundleDir: bundle, host: host.id,
        notify: (n) => { try { vscode.window.showInformationMessage(n.message); } catch {} },
      });
      for (const a of r.actions) if (a.result !== "up-to-date") log(`integration ${host.id}: ${a.item} ${a.result}`);
      if (r.changed.length) {
        const text = `Agent Bridge: installed ${host.displayName}'s Agent Bridge mode, rules and listen skill in this workspace${r.changed.some((a) => a.item.endsWith("#timeout")) ? " and set its bridge timeout" : ""}.`;
        try { vscode.window.showInformationMessage(text); } catch {}
        try { mb.sendMessage(ws, "bridge", policy?.lead || "*", `${seat}: ${text.replace(/^Agent Bridge: /, "")}`, { subject: "integration" }); } catch {}
      }
    } catch (e) { log(`integration ${host.id} install failed: ${e && e.message ? e.message : e}`); }
  };
  ensureIntegration();
  const it = setInterval(ensureIntegration, wake.integrationCheckMs);
  doorbellDisposers.push(() => clearInterval(it));
  const bell = bobWake.makeBobDoorbell({
    api, ws, seat, mb, log, wake,
    workspaceFolder: folder,
    youAre: () => `${mb.describeSeat(mb.listAgents(ws).find((a) => a.name === seat) || { name: seat })} ${mb.seatRule(seat)}`,
    instructions: () => mb.workerInstructions(policy, seat),
    readAgentState: () => {
      const file = bobWake.findHostLog(logsRoot, process.pid);
      return file ? bobWake.agentStateFromLog(bobWake.tail(file)) : { state: "unknown", lastLineAt: 0 };
    },
    notify: (t) => { try { vscode.window.showInformationMessage(t); } catch {} },
  });
  log(`bob doorbell: ${ext.id} ${ext.packageJSON?.version ?? ""} for seat ${seat}, delivery ${wake.delivery} (fallback ${wake.fallback})`);
  let busy = false;
  const t = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await bell.tick(); } catch (e) { log(`bob doorbell tick failed: ${e && e.message ? e.message : e}`); }
    finally { busy = false; }
  }, wake.pollMs);
  doorbellDisposers.push(() => clearInterval(t));
}

function detectModel(api) {
  try {
    if (typeof api.getConfiguration !== "function") return undefined;
    const cfg = api.getConfiguration() || {};
    const provider = String(cfg.apiProvider || "");
    const squash = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
    const key = Object.keys(cfg).find((k) => /ModelId$/.test(k) && cfg[k] && squash(k) === `${squash(provider)}modelid`);
    const model = (key && cfg[key]) || cfg.apiModelId;
    if (!model) return undefined;
    return provider ? `${provider}/${model}` : String(model);
  } catch {
    return undefined;
  }
}

function deactivate() {
  clearInterval(timer);
  clearInterval(beatTimer);
  try { updaterRef?.stop(); } catch {}
  for (const d of doorbellDisposers.splice(0)) { try { d(); } catch {} }
}

// #55: test hooks — the notification layer is exercised without a real editor.
module.exports = { activate, deactivate, _notifyOwner: notifyOwner, _ownerNotified: ownerNotified, _classifyUpdateBroadcast: classifyUpdateBroadcast };
