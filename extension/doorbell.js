// Agent Bridge doorbell — the hot-swappable half of the extension (v0.7.0
// Task 13, #31). The VSIX ships only a thin shim (./extension.js): it detects
// the workspace, then loads THIS module from the installed release folder
// (<ws>/.agent-bridge/runtime/<version>/extension/ in a workspace runtime,
// else beside the shim) and calls start(ctx) / stop().
//
// A swap (stop() then a fresh module's start(handover)) must not drop an
// in-flight request, duplicate a host event, or lose an approval or
// delegation wait. stop() therefore:
//   - clears every timer it started (tick, beat, stale, holds, updater);
//   - removes every listener it added on the host's task API — the roo-family
//     API object extends Node's EventEmitter (corpora/vendor/zoo-code/
//     observed/extension-api-3.91.md O1; Tier B note listener-removal-3.91.md),
//     so api.removeListener(event, fn) exists and every api.on registration
//     goes through a recorder in makeDoorbell;
//   - hands the in-flight state of every seat to the shim, which passes it to
//     the new doorbell's start(handover) — also persisted in
//     inflight-<seat>.json for a full window reload.
//
// Grounding: see ./extension.js (the shim) for the shared header; everything
// here is today's activate() body after workspace detection, moved not
// rewritten, plus the listener recorder and the handover in/out.

const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createHash } = require("node:crypto");

// #120 (v0.7.12 Part B): closeRequest lives in the mailbox (server/src/
// mailbox.ts, exported by the built mailbox.mjs the doorbell already loads
// as `mb`). The doorbell calls mb.closeRequest for every terminal close —
// never a copy — so the doorbell process and the server process share one
// claim path: the atomic rename of the request's envelope to the tombstone
// closed-<msgId>.json, with exactly one terminal journal entry on the
// winner. See mailbox.ts for the full contract ("claimed" /
// "already-closed" / "no-envelope" / "failed").

// v0.7.1 #98: does a request body name `folder` as a path? A path separator,
// colon, quote or the text's edge must sit at each end of the match, so
// naming a WORKTREE inside the main folder (dev/ab-wt-*) is a worktree name,
// not the main checkout's. Case-insensitive (macOS and Windows paths).
function containsPath98(body, folder) {
  if (!body || !folder) return false;
  const hay = body.toLowerCase();
  const needle = folder.toLowerCase();
  let at = hay.indexOf(needle);
  while (at !== -1) {
    const before = at === 0 ? " " : hay[at - 1];
    const end = at + needle.length;
    const after = end >= hay.length ? " " : hay[end];
    if ("\\/: \t\n\"'`".includes(before) || "\\/: \t\n\"'`".includes(after)) return true;
    at = hay.indexOf(needle, at + 1);
  }
  return false;
}

// #55: owner-level events already raised as editor notifications this life.
// Keyed by event kind + identity so each event notifies once, never per tick.
// Module-level: the shim re-exports the hooks below for the tests.
const ownerNotified = new Set();
/** #55: which owner-level event (if any) an updater broadcast represents.
 * "another-window-updating" is a normal state (item 11), never an alert. */
function classifyUpdateBroadcast(text) {
  if (/\bUPDATE FAILED\b/.test(text)) return "update-failed";
  if (/\bDEFERRED\b/.test(text) && !/another window/i.test(text)) return "update-deferred";
  if (/\bwaiting-idle\b/i.test(text)) return "update-waiting";
  return null;
}

/**
 * The palette line for a manual update check's result, or undefined for a
 * status that shows none. v0.7.7 round 6 (review, LOW): "above-pin" (the
 * install is newer than runtime.pin) has its own line; it used to share
 * "pinned"'s, which said the newest RELEASE was above the pin.
 */
function updateCheckMessage(r, home) {
  return { "up-to-date": `Agent Bridge is up to date (${r.current}).`, "no-releases": "No release tags found on the remote.",
    "staging-failed": `Update ${r.latest} failed its staged build (attempt ${r.attempts ?? "?"}); staying on ${r.current}.`, "another-window-updating": "Another window is already updating.",
    "staging-capped": `Update ${r.latest} failed its staging ${r.attempts} times; not retried until a newer tag appears or you ask again.`,
    "disk-floor": `Update ${r.latest} not staged: free disk is below the floor. Free space and try again.`,
    "updates-paused": "Updates are paused by policy (updates.paused); nothing is fetched or staged.",
    "pinned": `Newest release ${r.latest} is above the policy runtime.pin ${r.pin}; staying on ${r.current}.`,
    "above-pin": `The installed ${r.current} is above the policy runtime.pin ${r.pin}; nothing is staged and the updater never downgrades. Set the pin to ${r.current} or remove it.`,
    "pin-missing": `The policy runtime.pin ${r.pin} names no release tag; nothing staged, staying on ${r.current}.`,
    "deferred-busy": `Update ${r.latest} deferred; a doorbell task is open.`, "not-a-git-install": `${home} is not a git clone; cannot self-update.`, "error": `Update check failed: ${r.error}` }[r.status];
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

/**
 * The Handover carried across a doorbell swap (plan Task 13): per seat, the
 * in-flight request exactly as the inflight file persists it for a reload —
 * plus the live in-memory waits (approval, question) a reload would lose and
 * a swap must not.
 * @typedef {Object} Handover
 * @property {Record<string, { current?: {
 *   msgId: string; taskId: string; childTaskId?: string;
 *   waitingSince?: number; question?: string;
 *   pendingApproval?: { kind: string; detail: string; askTs: number } | null;
 *   approvalSince?: number | null; lastAt?: number;
 *   lastApprovalAlertHash?: string | null; childStartedAt?: number; childLastProgressAt?: number; childStallNotified?: boolean;
 * } }>} seats
 */

/** The one live start() in this module (one window, one doorbell generation). */
let active = null;
/** #120: the mailbox module (ESM) once start() has loaded it — the doorbell's
 * closeRequest re-export reads its closeRequest (the shared claim path). */
let doorbellMailboxMod = null;
/** The journal copy, loaded once (ESM) for seatBusy (Task 14's idle wait). */
let journalMod = null;
const journalReady = import(pathToFileURL(path.join(__dirname, "journal.mjs")).href)
  .then((m) => { journalMod = m; })
  .catch(() => { /* seatBusy falls back to "not busy" */ });

/**
 * Start the doorbell for a workspace. Idempotent: stops a previous start()
 * first, so a swap is always stop() -> fresh module -> start(handover).
 * @param {Object} ctx
 * @param {string|null} ctx.ws    the workspace the shim attached to (null: run
 *                                only the updater, as the no-workspace paths do)
 * @param {object} ctx.context    the extension context (unused for state; the
 *                                doorbell tracks its own subscriptions)
 * @param {object} ctx.out        the output channel (created by the shim)
 * @param {string} [ctx.attachNote]  why the window attached to no workspace
 * @param {Handover} [ctx.handover]  in-flight state from a previous stop()
 */
/**
 * #130: register a palette command, skipping (not throwing on) an id that is
 * already registered. VS Code's registerCommand throws on a duplicate id; a
 * throw here used to abort start() and leave the window with no doorbell.
 * The id's existing owner (the idle shim, or a doorbell that has not yet been
 * disposed) keeps it; the skip is logged.
 */
function registerCommandOnce(A, id, fn) {
  try {
    return vscode.commands.registerCommand(id, fn);
  } catch (e) {
    if (!/already exists/.test(String(e && e.message ? e.message : e))) throw e;
    try { A.ctx.out.appendLine(`command ${id} is already registered; keeping the existing one`); } catch { /* no output channel */ }
    return { dispose() {} };
  }
}

// #237: a failed send, reply or close is logged, never swallowed: a lost alert
// or answer otherwise looks like a stalled seat.
let lostLog = () => {};
function lostWrite(op, e) {
  try { lostLog(`[${new Date().toISOString()}] NOT DELIVERED (${op}): ${e?.message ?? e}`); } catch { /* no output channel */ }
}

async function selfHealOnActivation({ ws, out, mb, hostsMod, registryFor }) {
  // --- C (#32): self-heal on activation, on the workspace the shim chose ----
  // #119 (owner ruling, 2026-11-01): the same activation self-heal also
  // repairs hooks — repoints stale agent-bridge hook commands at the
  // workspace runtime CLI and restores missing ones. The updater runs the
  // identical repair after a swap (updater.js post-swap: `session-start`,
  // which is runFix), so activation and update converge on the same hooks.
  let healRoot = ws;
  const serverEntryFor = (host) => {
    // Same shape the CLI writes. v0.6.8 (#53): one copy per workspace — the
    // entry points into <ws>/.agent-bridge/runtime/<version>/ through the
    // host's own workspace variable (${workspaceFolder} for roo/vscode/bob;
    // ${CLAUDE_PROJECT_DIR:-.} for claude-code, mcp.md:119,123). The runtime
    // version is this release's own (this code ships inside it).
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
    try { mb.sendMessage(ws, "agent-bridge", "*", `DOORBELL IDLE: self-heal failed: ${e && e.message ? e.message : e}`, { subject: "doorbell-idle" }); } catch (e) { lostWrite("sendMessage", e); }
  }
  if (healed.length > 0) {
    out.appendLine(`self-heal: restored agent-bridge entries in ${ws}: ${healed.join(", ")}`);
    try { mb.sendMessage(ws, "agent-bridge", "*", `BRIDGE HEALED ${healed.join(", ")}`, { subject: "bridge-healed" }); } catch (e) { lostWrite("sendMessage", e); }
  }
  // #119: the hook repair — the same writer the CLI's doctor --fix uses
  // (writeHostHooks through runFix). The doorbell cannot import the CLI's
  // module, so it runs the runtime's own CLI with `doctor --fix`, which
  // repairs configs AND hooks, then reports only the hook-relevant lines.
  // Runs on every activation and after a swap (the updater's post-swap
  // session-start), converging on the workspace runtime CLI hooks.
  try {
    // `home` is resolved later in start(); resolve the runtime home here the
    // same way the updater's runtimeHome does: <ws>/.agent-bridge/runtime/<this release>.
    const thisVersion = (() => { try { return require("./package.json").version; } catch { return null; } })();
    const healHome = process.env.AGENT_BRIDGE_HOME || (thisVersion ? path.join(ws, ".agent-bridge", "runtime", thisVersion) : null);
    const cliPath = healHome && fs.existsSync(path.join(healHome, "cli", "agent-bridge.mjs"))
      ? path.join(healHome, "cli", "agent-bridge.mjs")
      : null;
    if (cliPath) {
      const { spawn } = require("node:child_process");
      await new Promise((resolve) => {
        const p = spawn(process.execPath, [cliPath, "--workspace", ws, "doctor", "--fix"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        let buf = "";
        p.stdout?.on("data", (d) => { buf += String(d); });
        p.stderr?.on("data", (d) => { buf += String(d); });
        p.on("error", () => resolve());
        p.on("close", () => {
          for (const line of buf.split("\n")) {
            if (/hooks restored|hook\(s\) missing|hooks-runtime/.test(line)) out.appendLine(`self-heal (hooks): ${line.trim()}`);
          }
          resolve();
        });
        // The repair must never block activation for long.
        setTimeout(resolve, 30000).unref?.();
      });
    }
  } catch (e) {
    out.appendLine(`hooks self-heal failed: ${e && e.message ? e.message : e}`);
  }
}

function startTaskBoard(A, { ws, out, context }) {
  // --- DEL-21: Backlog.md board auto-open (design section 7) ----------------
  try {
    const boardOpen = require("./board-auto-open.js");
    const boardWatch = require("./board-watchdog.js");
    const boardToolMod = require("./board-tool.js");
    const { spawnBoardServer, runCliOutput } = require("./board-spawn.js");
    const http = require("node:http");
    // The board modules read fully-qualified keys ("agentBridge.board.autoOpen"), so
    // they get the root configuration; a section-scoped one made those lookups
    // resolve to agentBridge.agentBridge.board.* and always return the default.
    const boardCfg = vscode.workspace.getConfiguration();
    const urlOf = () => {
      try {
        const YAML = require("yaml");
        const parsed = YAML.parse(fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8"));
        const port = Number(parsed?.default_port);
        return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 6420}/`;
      } catch { return "http://127.0.0.1:6420/"; }
    };
    const readMcpConfigured = (root) => {
      const files = [".vscode/mcp.json", ".bob/mcp.json", ".cursor/mcp.json", ".roo/mcp.json"];
      for (const f of files) {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(root, ...f.split("/")), "utf8"));
          // The bridge writes the entry under the registry id "backlog.md".
          const servers = cfg.mcpServers ?? cfg.servers ?? {};
          if (servers["backlog.md"] || servers.backlog) return true;
        } catch { /* absent or not JSON */ }
      }
      return false;
    };
    // v0.7.0 defect 5: the board tool's id and version come from the shipped
    // registry/tools.json (the v0.6.8 registry), never a literal.
    const boardToolEntry = boardToolMod.boardToolFromRegistry(path.join(__dirname, "registry", "tools.json"));
    const isBoardUpHttp = (url) => new Promise((resolve) => {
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
    });
    const trusted = () => {
      try { return typeof vscode.workspace.isTrusted === "boolean" ? vscode.workspace.isTrusted : true; } catch { return true; }
    };
    /** The pinned board CLI path through the profile entry, or null. */
    const cliForBoard = () => {
      const ctl = boardOpen.makeBoardAutoOpen({
        ws, config: boardCfg, workspaceState: context.workspaceState,
        probe: { isBoardUp: async () => false }, startServer: async () => ({ ok: false }),
        hasSimpleBrowser: false, showInBrowser: async () => {}, openExternal: async () => {},
        notify: () => {}, backlogTool: boardToolEntry, log: () => {},
      });
      return ctl.boardCli();
    };
    // v0.7.0 defect 4: the spawn resolves only after the child's own
    // `spawn`/`error` event, so a missing binary is {ok:false} and logged,
    // never silent. The host's own binary is the node that runs the pinned
    // CLI (process.execPath with ELECTRON_RUN_AS_NODE=1): a `node` looked up
    // on the extension host's PATH is never assumed.
    const startServerHttp = async (cmd, args, cwd) => {
      // `cmd` is "node" from the controller; translate to the host binary.
      const useCmd = cmd === "node" ? process.execPath : cmd;
      const useArgs = cmd === "node" ? args : [cmd, ...args];
      const r = await spawnBoardServer(useCmd, useArgs, {
        cwd: cwd ?? ws,
        env: { ELECTRON_RUN_AS_NODE: "1" },
        log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
      });
      if (r.ok && r.child) {
        A.disposers.push(() => { try { r.child.kill(); } catch {} });
      }
      return r.ok ? { ok: true, child: r.child } : { ok: false, error: r.error };
    };
    const boardCtl = boardOpen.makeBoardAutoOpen({
      ws,
      config: boardCfg,
      workspaceState: context.workspaceState,
      probe: { isBoardUp: isBoardUpHttp },
      startServer: (cmd, args) => startServerHttp(cmd, args),
      hasSimpleBrowser: (() => {
        try { return vscode.extensions.all.some((e) => String(e.id).toLowerCase() === "vscode.simple-browser"); } catch { return false; }
      })(),
      backlogTool: boardToolEntry,
      isWorkspaceTrusted: trusted,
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
      // v0.7.0: the port through the pinned CLI's own `config get defaultPort`
      // (ADVANCED-CONFIG.md:10,33), run as the host binary; the YAML read in
      // boardUrl/defaultPort stays as the fallback.
      readPortThroughCli: async () => {
        const cli = cliForBoard();
        if (!cli) return null;
        const r = await runCliOutput(process.execPath, [cli, "config", "get", "defaultPort"], {
          cwd: ws, env: { ELECTRON_RUN_AS_NODE: "1" }, timeoutMs: 5000,
        });
        if (!r.ok) return null;
        const port = Number(String(r.stdout).trim());
        return Number.isInteger(port) && port > 0 ? port : null;
      },
      log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
    });
    A.subs.push(registerCommandOnce(A, "agentBridge.openBoard", () => boardCtl.openNow()));
    // v0.7.0 defect 3: the watchdog re-checks every 15 s and restarts a dead
    // server with a 5/15/30/60 s back-off; a board another window already
    // serves (the port answers) is left alone. Its timers are stopped by
    // stop() through the recorder below, so a hot swap leaves no orphan.
    const boardDog = boardWatch.makeBoardWatchdog({
      ws,
      probe: { isBoardUp: isBoardUpHttp },
      cliPath: cliForBoard,
      startBoard: (cmd, args, opts) => startServerHttp(cmd, args, opts?.cwd),
      killBoard: () => { /* only a child we started is killed, by its disposer */ },
      onRecovered: () => { boardCtl.ensure({ firstInstall: false, mcpConfigured: readMcpConfigured(ws) }).catch(() => {}); },
      isWorkspaceTrusted: trusted,
      settings: { autoStart: boardCfg.get("agentBridge.board.autoStart", true) },
      log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
    });
    A.disposers.push(() => boardDog.stop());
    boardDog.start().catch(() => {});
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
}

async function start(ctx) {
  if (active) await stop();
  const A = {
    ctx,
    timers: [],      // every setInterval/setTimeout this start() owns
    disposers: [],   // per-doorbell cleanups (the delegation abort-hold, spawned board server, bob integration timer)
    subs: [],        // disposables from registerCommand
    listeners: [],   // [api, event, fn] added on host APIs; removed by stop()
    doorbells: [],
    updater: null,
  };
  active = A;
  const { out, handover } = ctx;
  lostLog = (s) => out.appendLine(s);
  const ws = ctx.ws || null;
  const attachNote = ctx.attachNote;
  const context = ctx.context;

  const mb = await import(pathToFileURL(path.join(__dirname, "mailbox.mjs")).href);
  doorbellMailboxMod = mb; // #120: the closeRequest re-export's module
  const hostsMod = await import(pathToFileURL(path.join(__dirname, "hosts.mjs")).href);
  // #84: this editor window's id — the heartbeat records which window holds
  // each seat's doorbell (vscode.env.sessionId, vendored vscode-api.d.ts.md:10795-10799).
  const windowId = (() => { try { return vscode.env.sessionId; } catch { return "unknown-window"; } })();

  // A window that attached to no workspace (or an ambiguous one) still runs
  // the updater: that window is the one most in need of a fix (#57).
  if (!ws) {
    startUpdater(A, context, { ws: null, doorbells: [], mb, hostsMod, attachNote });
    return;
  }

  // --- which hosts exist, from the registry + workspace policy (part R) -----
  const policyFor = (w) => {
    const pr = mb.loadPolicy(w);
    return pr.error ? undefined : pr.policy;
  };
  const registryFor = (w) => hostsMod.mergeHosts(hostsMod.loadRegistry(__dirname), policyFor(w)?.hosts);

  await selfHealOnActivation({ ws, out, mb, hostsMod, registryFor });
  const registry = registryFor(ws);
  const policy = policyFor(ws);
  const BRIDGE_TOOLS = hostsMod.toolsList();

  startTaskBoard(A, { ws, out, context });

  // --- bob-api hosts (IBM Bob IDE): own adapter, see ./bob-wake.js ---------
  for (const host of registry.hosts.filter((h) => h.api === "bob-api" && h.wake)) {
    try { startBobDoorbell(A, host, { ws, mb, policy, out }); } catch (e) {
      out.appendLine(`bob doorbell for ${host.id} not started: ${e && e.message ? e.message : e}`);
    }
  }

  // --- find every installed roo-family extension the registry knows ----------
  const hasTaskApi = (exports) =>
    exports &&
      typeof exports.startNewTask === "function" &&
      typeof exports.on === "function";

  const rooEntries = registry.hosts.filter((h) => h.api === "roo-family");
  const knownIds = rooEntries.flatMap((h) => h.match.extensionIds ?? []);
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
      const host =
        entry ??
        rooEntries.find((h) => (h.match.extensionIds ?? []).some((known) => known.split(".")[1] === id.split(".")[1])) ??
        rooEntries[0];
      if (!host) continue;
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
    startUpdater(A, context, { ws, doorbells: [], mb, hostsMod, attachNote: "no agent extension with a task API found in this window" });
    return;
  }
  for (const m of matched) out.appendLine(`Using agent extension: ${m.id} (host ${m.host.id}, seat ${m.host.defaultSeat})`);

  // --- one doorbell per matched host; two forks installed -> two seats -------
  const doorbells = matched.map((m) => makeDoorbell(A, m, { ws, mb, hostsMod, policy, BRIDGE_TOOLS, handover }));
  A.doorbells = doorbells;

  // --- alwaysAllow repair, per host config -----------------------------------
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
  A.ensureAlwaysAllow = ensureAlwaysAllow;

  function makeDoorbell(A, { ext, id, api, host }, shared) {
    const { ws, mb, handover } = shared;
    const SEAT = host.defaultSeat; // the seat this host's doorbell answers as

    // --- Task 13: every api.on registration is recorded so stop() can
    // remove it (the API extends Node's EventEmitter — Tier B note
    // listener-removal-3.91.md). After a swap, listenerCount is unchanged.
    const listeners = [];
    const on = (ev, fn) => {
      listeners.push([ev, fn]);
      api.on(ev, fn);
    };
    const removeListeners = () => {
      for (const [ev, fn] of listeners) {
        try { api.removeListener(ev, fn); } catch { /* a host without removal: generation-guarded below */ }
      }
      listeners.length = 0;
    };
    A.listeners.push(removeListeners);

    // --- Who this agent is, for the seat record and every task ---
    const pkg = ext.packageJSON || {};
    const product = pkg.displayName || id;
    const productId = pkg.version ? `${id} ${pkg.version}` : id;
    const ide = (vscode.env && vscode.env.appName) || undefined;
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

    // #62 (v070 brief, rulebook §1): the command lists are applied only in a
    // workspace whose bridge provides the lead's decide — without it every
    // lead-decidable command would become an owner click. The decide tool
    // reaching this seat is proven by the host's own MCP config for the
    // bridge (alwaysAllow holds every shipped tool, #42), so its presence
    // there means this workspace's bridge was initialised with decide.
    // Captured once, before the doorbell's own alwaysAllow repair (#42)
    // re-adds every shipped tool: the repair would otherwise make the gate
    // always true.
    let decideProvided = null;
    function workspaceHasDecide() {
      if (decideProvided !== null) return decideProvided;
      decideProvided = false;
      try {
        const cfgPath = host.mcpConfig && host.mcpConfig.path
          ? path.join(ws, ...String(host.mcpConfig.path).split("/"))
          : null;
        if (!cfgPath || !fs.existsSync(cfgPath)) return decideProvided;
        const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        const entry = (cfg.mcpServers ?? cfg.servers ?? {})["agent-bridge"];
        decideProvided = Boolean(entry && (entry.alwaysAllow ?? []).includes("decide"));
      } catch {
        /* unreadable: no decide proven */
      }
      return decideProvided;
    }
    // #62 (v0.7.7): the effective command list's hash applied to the worker
    // during THIS doorbell's lifetime. In memory on purpose: every doorbell
    // start applies the list again; within one lifetime an unchanged hash is
    // skipped.
    // v0.7.7 round 6 (review, LOW): does Zoo keep a startNewTask
    // configuration for later tasks? Per the vendor notes, yes — it is not
    // per-task. createTask passes it to contextProxy.setValues and writes
    // allowedCommands/deniedCommands to the editor's GLOBAL setting
    // (corpora/vendor/zoo-code/observed/command-policy-3.91.md:30, setValues
    // at :42); extension-api-3.91.md:14 records the configuration as
    // "persisted into the user's settings". At activation Zoo copies that
    // setting into its global state only when the state's list is empty
    // (command-policy-3.91.md:12). The notes do NOT show that the list in
    // force after a reload is the one this doorbell last applied (the owner
    // or another window can change Zoo's lists in between), so the record on
    // disk — written when a task applied the list — is not proof after a
    // restart. On every doorbell start it is marked appliedThisStart: false;
    // doctor (server/src/doctor.ts checkCommandPolicy) reports the list as
    // not yet applied until the next task applies it and sets it true.
    let appliedCommandsHash = null;
    {
      const appliedFile = path.join(ws, ".agent-bridge", `applied-commands-${SEAT}.json`);
      try {
        const rec = JSON.parse(fs.readFileSync(appliedFile, "utf8"));
        if (rec && rec.appliedThisStart !== false) {
          fs.writeFileSync(appliedFile, JSON.stringify({ ...rec, appliedThisStart: false }) + "\n");
        }
      } catch { /* no record (nothing applied yet) or unreadable: doctor already reports not applied */ }
    }

    // --- In-flight persistence (survives a window reload) ---
    const inflightFile = path.join(ws, ".agent-bridge", `inflight-${SEAT}.json`);
    // --- #151: the request envelope -------------------------------------------
    // A dispatched request's exact assembled prompt is persisted under
    // .agent-bridge/requests/<msgId>.json, written atomically by the tick
    // BEFORE startNewTask runs and never rewritten. It holds everything a
    // later doorbell needs to replay the request byte for byte after a
    // reload: the message ids, the sender, the full prompt text, the worktree
    // pin and the command settings the task started with. It is deleted at
    // the terminal outcome (finish / cleared-stale / released-unknown /
    // interrupted / cancelled / dropped); a request whose envelope write
    // fails never starts a task (the requester gets the start-failure ERROR).
    const requestsDir = path.join(ws, ".agent-bridge", "requests");
    const envelopeFileFor = (msgId) => path.join(requestsDir, `${msgId}.json`);
    /** #151: write a request's envelope (atomic, once). Throws on failure. */
    function writeEnvelope(msgId, fields) {
      let text;
      try { text = fs.readFileSync(envelopeFileFor(msgId), "utf8"); } catch { text = null; }
      if (text !== null) return JSON.parse(text); // never rewritten
      const env = { msgId, ts: new Date().toISOString(), ...fields };
      fs.mkdirSync(requestsDir, { recursive: true });
      const tmp = `${envelopeFileFor(msgId)}.tmp-${process.pid}-${createHash("sha256").update(msgId + String(process.hrtime.bigint())).digest("hex").slice(0, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify(env));
      try { fs.renameSync(tmp, envelopeFileFor(msgId)); }
      catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
      return env;
    }
    /** #151: read a request's envelope, or null when it has none (a request from before v0.7.12). */
    function readEnvelope(msgId) {
      try { return JSON.parse(fs.readFileSync(envelopeFileFor(msgId), "utf8")); } catch { return null; }
    }
    /** #151: delete a request's envelope; a no-op when it has none. */
    function deleteEnvelope(msgId) {
      try { fs.unlinkSync(envelopeFileFor(msgId)); } catch {}
    }
    /**
     * #151: the start-up sweep. An envelope whose msgId is in this seat's
     * in-flight marker is the live request — never touched. Any other
     * envelope under requests/ belongs to a request this seat finished (its
     * terminal delete was missed by a crash) or never took (a dispatch whose
     * startNewTask threw before the marker existed): the message is cancelled
     * or already replied to, so the envelope is stale evidence of a request
     * that will never run again here — removed, and the removal audited.
     * Only entries this format owns (`<uuid>.json`) are considered; the
     * sweep never touches anything else in the folder.
     *
     * #120 follow-up: a tombstone `closed-<uuid>.json` older than 7 days is
     * stale — by then no late closer can still race on that request — so it
     * is removed and the removal audited (`request-tombstone-swept`). A
     * fresh tombstone stays: it is how a late closer still sees
     * "already-closed" and appends no second terminal entry.
     */
    const TOMBSTONE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
    function sweepRequests() {
      let names;
      try { names = fs.readdirSync(requestsDir); } catch { return; }
      const liveMsgId = (() => {
        try { return JSON.parse(fs.readFileSync(inflightFile, "utf8")).msgId; } catch { return undefined; }
      })();
      for (const name of names) {
        const tombstone = /^closed-([0-9a-f-]{36})\.json$/i.exec(name);
        if (tombstone) {
          const file = path.join(requestsDir, name);
          let ageMs;
          try { ageMs = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
          if (ageMs < TOMBSTONE_MAX_AGE_MS) continue; // fresh: a late closer may still need it
          try { fs.unlinkSync(file); } catch {}
          try {
            mb.appendAudit(ws, { event: "request-tombstone-swept", seat: SEAT, pid: process.pid, messageId: tombstone[1], ageDays: Math.round(ageMs / 86400000) });
          } catch {}
          continue;
        }
        if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue;
        const msgId = name.slice(0, -".json".length);
        if (msgId === liveMsgId) continue;
        try { fs.unlinkSync(envelopeFileFor(msgId)); } catch {}
        try {
          mb.appendAudit(ws, { event: "request-envelope-swept", seat: SEAT, pid: process.pid, messageId: msgId, live: false });
        } catch {}
      }
    }
    function saveInflight() {
      // v0.7.15: an adopted task has no bridged request to persist.
      if (!current || !current.taskId || !current.msg) return;
      try {
        fs.writeFileSync(inflightFile, JSON.stringify({
          msgId: current.msg.id,
          from: current.msg.from,
          taskId: current.taskId,
          ...(current.childTaskId ? { childTaskId: current.childTaskId } : {}),
          startedAt: current.lastAt ?? Date.now(),
          ...(current.childStartedAt ? { childStartedAt: current.childStartedAt } : {}),
          ...(current.childLastProgressAt ? { childLastProgressAt: current.childLastProgressAt } : {}),
          ...(current.childStallNotified ? { childStallNotified: true } : {}),
        }));
      } catch (e) {
        out.appendLine(`inflight save failed: ${e && e.message ? e.message : e}`);
      }
    }
    function clearInflight() {
      try { fs.unlinkSync(inflightFile); } catch {}
    }

    // --- agent state tracking ---
    let state = "unknown";
    // #120 (v0.7.12 Part B): the dispatching flag. True ONLY across the
    // startNewTask await (dispatch and resume alike); dispatchingSince is when
    // it went true. While true, the tick's dispatch branch is gated (a request
    // that arrives mid-await stays queued) and isIdle is false — the seat is
    // committed to starting that task, it is not free. Cleared in a finally
    // so a throwing startNewTask can never leave it stuck true.
    let dispatching = false;
    let dispatchingSince = null;
    const stackEmpty = () => {
      try { return (api.getCurrentTaskStack() ?? []).length === 0; } catch { return false; }
    };
    let current = null; // { msg, taskId, childTaskId, result, question }
    const lastText = new Map(); // taskId -> latest completion_result text
    const isTracked = (taskId) =>
      current && (taskId === current.taskId || (current.childTaskId && taskId === current.childTaskId));

    // --- Task 13: re-attach the in-flight request handed over by a swap ----
    // The handover carries what a reload would rebuild from inflight-<seat>.json
    // plus the live waits (pending approval, forwarded question) a swap must
    // not lose. The host task itself is untouched by the swap.
    const handed = handover?.seats?.[SEAT]?.current;
    if (handed && handed.msgId) {
      const msg = (() => { try { return mb.allMessages(ws).find((m) => m.id === handed.msgId); } catch { return undefined; } })();
      if (msg && !msg.cancelled) {
        current = {
          msg,
          taskId: handed.taskId,
          childTaskId: handed.childTaskId ?? null,
          question: handed.question ?? null,
          lastAt: handed.lastAt ?? Date.now(),
          pendingApproval: handed.pendingApproval ?? null,
          approvalSince: handed.approvalSince ?? null,
          approvalNotified: true, // a swap is not news; never re-alert from here
          waitingSince: handed.waitingSince ?? null,
          swapped: true, // Task 13: tick() must not release it as restored-idle
          // #178: the press-confirm watch survives the swap (stop() cleared
          // its timer); the fresh doorbell re-arms it below with the
          // remaining window.
          pressConfirm: handed.pressConfirm ?? null,
          lastApprovalAlertHash: handed.lastApprovalAlertHash ?? null,
          childStartedAt: handed.childStartedAt ?? null,
          childLastProgressAt: handed.childLastProgressAt ?? null,
          childStallNotified: handed.childStallNotified ?? false,
        };
        recordPendingApproval();
        if (current.pressConfirm) {
          current.pressConfirm.timer = null;
          schedulePressConfirm();
        }
        log(`re-attached in-flight request ${msg.id} (${product} task ${handed.taskId}) after a doorbell swap`);
      }
    }

    on("taskActive", (taskId) => {
      state = "busy";
      if (current && taskId === current.taskId) {
        current.lastAt = Date.now();
        // #178: the task resumed — the strongest settle there is.
        if (current.pressConfirm) settlePressConfirm(true);
        if (current.pendingApproval) {
          current.pendingApproval = null;
          current.approvalSince = null;
          current.lastApprovalAlertHash = null;
          current.approvalNotified = false;
          recordPendingApproval();
        }
        // #180: the task resumed, so whatever ask it was waiting on is
        // settled — the approval-notify tick must not re-alert for it.
        if (current.lastAsk) current.lastAsk.answered = true;
        current.waitingSince = null;
        current.approvalNotified = false;
        jr("step", { ...(current.msg ? { task: current.msg.id } : {}), text: `${product} task ${taskId} started` });
        return;
      }
      // v0.7.15 A1/A2: ADOPTION. A task the seat's own window started with
      // no bridged request behind it — the owner starting a task by hand in
      // the panel, or an interrupt instruction running as a NEW task with no
      // tracked request — had no doorbell state at all, so its approval
      // asks were never recorded (the 70-minute lead-zoo stall). Adopt it:
      // a `current` with msg null (there is no request to reply to, finish,
      // or release — only the seat's prompt record and the by-seat decide).
      if (!current && taskId) {
        current = {
          msg: null,
          taskId,
          childTaskId: null,
          question: null,
          lastAt: Date.now(),
          pendingApproval: null,
          approvalNotified: false,
          approvalSince: null,
          waitingSince: null,
          stallNotified: false,
        };
        jr("step", { text: `${product} task ${taskId} adopted (started in this window with no bridged request)` });
        log(`adopted ${product} task ${taskId} (started in this window, no bridged request)`);
        // #45 guard: a task RESTORED into the panel (its history ts predates
        // this window) that the owner goes back to working in is NOT ours to
        // adopt — the seat keeps reporting "waiting: host task open" and
        // delivery stays queued behind it. The check is async (the host
        // history); the adoption is dropped the moment it says restored.
        (async () => {
          try {
            if (typeof api.getTaskHistoryItem !== "function") return;
            const item = await api.getTaskHistoryItem(taskId);
            const ts = item && typeof item.ts === "number" ? item.ts : undefined;
            if (ts !== undefined && ts < activatedAt && current && current.msg === null && current.taskId === taskId) {
              current = null;
              log(`did not adopt ${product} task ${taskId}: it predates this window (restored into the panel, not window-started)`);
            }
          } catch { /* unknowable: keep the adoption */ }
        })();
      }
    });
    for (const ev of ["taskIdle", "taskInteractive", "taskCompleted", "taskAborted", "taskResumable"]) {
      on(ev, (taskId) => {
        state = "idle";
        // v0.7.15: a terminal event on the seat's ADOPTED task ends the
        // adoption — the seat returns to the queue. A bridged request is
        // finished by its own paths (finish()/applyInterrupt()); an adopted
        // task is dropped when it completes or aborts.
        if (current && current.msg === null && taskId && taskId === current.taskId && (ev === "taskCompleted" || ev === "taskAborted")) {
          current = null;
          try { fs.unlinkSync(promptFile); } catch {}
          log(`adopted ${product} task ${taskId} ended (${ev}); seat back to the queue`);
        }
      });
    }

    // --- #45: a task restored into the panel by a window reload ------------
    const activatedAt = Date.now();
    const seenSince = new Set(); // task ids with any host event since activation
    for (const ev of ["taskActive", "taskInteractive", "taskIdle", "taskCompleted", "taskAborted", "taskResumable", "taskDelegated", "taskDelegationCompleted", "taskDelegationResumed"]) {
      on(ev, (taskId) => { if (taskId) seenSince.add(taskId); });
    }
    on("message", (e) => { if (e && e.taskId) seenSince.add(e.taskId); });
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
      // v0.7.15: an adopted task (no bridged request) is busy on a window task.
      if (current) return current.msg ? `busy: request ${current.msg.id}${current.taskId ? ` (task ${current.taskId})` : ""}` : `busy: window task ${current.taskId ?? "?"} (no bridged request)`;
      if (stackEmpty() || state === "idle") return "attached";
      const top = topTask();
      return restoredIdle(top) ? "attached" : `waiting: host task ${top ?? "?"} open`;
    }
    function inflightInfo() {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(inflightFile, "utf8")); } catch { return undefined; }
      if (!saved || !saved.msgId || !saved.taskId) return undefined;
      const ageMinutes = typeof saved.startedAt === "number" ? Math.max(0, Math.round((Date.now() - saved.startedAt) / 60000)) : undefined;
      // #108: minutes since the last progress signal, so `agents` and
      // `status` can say "last progress <n> min ago" — the live value from
      // the doorbell's own tracking (lastAt is every host message, and the
      // message handler resets it on each event).
      const lastProgressMinutesAgo = current && current.msg && current.msg.id === saved.msgId && typeof current.lastAt === "number"
        ? Math.max(0, Math.round((Date.now() - current.lastAt) / 60000))
        : undefined;
      return { requestId: saved.msgId, taskId: saved.taskId, ...(ageMinutes !== undefined ? { ageMinutes } : {}), ...(lastProgressMinutesAgo !== undefined ? { lastProgressMinutesAgo } : {}) };
    }
    const approvalFile = path.join(ws, ".agent-bridge", `approval-${SEAT}.json`);
    const decisionFile = path.join(ws, ".agent-bridge", `decision-${SEAT}.json`);
    // v0.7.1 #88 (a): the lead's reload instruction. Authority was checked on
    // the mailbox side (policy lead / human seat, audited); here the doorbell
    // owns the editor: reload its own window. v0.7.0's journal and auto-resume
    // bring this seat's task back, and the new release's decide can answer a
    // prompt this release cannot.
    const reloadFile = path.join(ws, ".agent-bridge", `reload-${SEAT}.json`);
    function applyReload() {
      let rl;
      try { rl = JSON.parse(fs.readFileSync(reloadFile, "utf8")); } catch { return; }
      try { fs.unlinkSync(reloadFile); } catch {}
      if (!rl || !rl.by) return;
      try {
        mb.appendAudit(ws, { event: "seat-reload-applied", seat: SEAT, pid: process.pid, by: rl.by, reason: String(rl.reason ?? "").slice(0, 500) });
      } catch {}
      log(`reloading this window on ${rl.by}'s request: ${rl.reason ?? "reload requested over the bridge"}`);
      try {
        mb.sendMessage(ws, SEAT, rl.by, `RELOADING: ${SEAT}'s window is reloading now on your request${rl.reason ? ` (${rl.reason})` : ""}; the task resumes from its journal.`, { subject: "reloading" });
      } catch {}
      try {
        vscode.commands.executeCommand("workbench.action.reloadWindow");
      } catch (e) {
        log(`reloadWindow failed: ${e && e.message ? e.message : e}`);
      }
    }
    // #59: the lead's interrupt instruction. Authority was checked on the
    // mailbox side (policy lead / interruptibleBy / human seat, audited);
    // here the doorbell owns the host API: cancel the running task —
    // whichever request started it, including a delegated subtask
    // (cancelCurrentTask acts on the current task, and the delegated child
    // IS the current task during a delegation; Tier B
    // delegation-events-3.91) — tell the interrupted requester once, and
    // notify the owner (#55). The optional instruction message is already
    // queued with a front priority by the mailbox side.
    const interruptFile = path.join(ws, ".agent-bridge", `interrupt-${SEAT}.json`);
    function applyInterrupt() {
      let it;
      try { it = JSON.parse(fs.readFileSync(interruptFile, "utf8")); } catch { return; }
      try { fs.unlinkSync(interruptFile); } catch {}
      if (!it || !it.by) return;
      // #178: an interrupt settles a pending decision at once. The decision
      // file is removed before any tick can apply it, the decider is told
      // NOT APPLIED, and the stale approval record goes with it — nothing is
      // pressed for a task that no longer runs.
      let dec178 = null;
      try { dec178 = JSON.parse(fs.readFileSync(decisionFile, "utf8")); } catch {}
      if (dec178 && dec178.by) {
        try { fs.unlinkSync(decisionFile); } catch {}
        try {
          mb.sendMessage(ws, SEAT, dec178.by, `DECISION NOT APPLIED: the task was interrupted (request ${dec178.requestId ?? "unknown"}); nothing was pressed.`, { subject: "decision-not-applied" });
        } catch {}
      }
      try { fs.unlinkSync(approvalFile); } catch {}
      const done = current;
      current = null;
      clearInflight();
      if (done && done.msg) deleteEnvelope(done.msg.id); // #151: INTERRUPTED is a terminal outcome
      clearAbortHold();
      if (done && done.msg) {
        try { mb.closeRequest(ws, SEAT, done.msg.id, "abandoned", `interrupted by ${it.by}: ${it.reason ?? "interrupted"}`.slice(0, 500)); } catch (e) { lostWrite("closeRequest", e); }
        try {
          // #98: say plainly that an interrupt instruction runs as a NEW task
          // with no memory of the interrupted one, so the lead never reads the
          // new task's account as the earlier task's.
          // #178: an open prompt is reported, not hidden — if a prompt was
          // pending when the interrupt landed, the reply says so, and only
          // that (no new status plumbing).
          const openPrompt178 = done.pendingApproval ? ` Note: a ${done.pendingApproval.kind} prompt may still be open in the panel.` : "";
          mb.replyTo(ws, SEAT, done.msg.id, `INTERRUPTED by ${it.by}: ${it.reason ?? "interrupted"}. Any instruction you sent with the interrupt runs as a new task with no memory of the interrupted one; do not read its account as the earlier task's.${openPrompt178}`, "abandoned");
        } catch (e) {
          log(`interrupt reply failed: ${e && e.message ? e.message : e}`);
        }
      }
      let stackNow = [];
      try { stackNow = api.getCurrentTaskStack() ?? []; } catch {}
      if (stackNow.length > 0) {
        try {
          api.cancelCurrentTask();
          log(`interrupt by ${it.by}: cancelled ${product} current task ${stackNow[0]} (request ${done ? done.msg.id : "none"} released)`);
        } catch (e) {
          log(`interrupt cancelCurrentTask failed: ${e && e.message ? e.message : e}`);
        }
      }
      try {
        mb.appendAudit(ws, { event: "interrupt-applied", seat: SEAT, pid: process.pid, by: it.by, reason: String(it.reason ?? "").slice(0, 500), ...(done ? { requestId: done.msg.id } : {}) });
      } catch {}
      notifyOwner("task-interrupted", `Agent Bridge: seat ${SEAT}'s task was interrupted by ${it.by}: ${it.reason ?? "interrupted"}`, "Show seat", "agentBridge.status");
      state = "idle";
    }
    function recordPendingApproval() {
      if (!current || !current.pendingApproval) { try { fs.unlinkSync(approvalFile); } catch {} recordPromptFile(); return; }
      try {
        fs.writeFileSync(approvalFile, JSON.stringify({
          // v0.7.15: an adopted task (msg null) has no request id.
          requestId: current.msg ? current.msg.id : null,
          kind: current.pendingApproval.kind,
          text: `${current.pendingApproval.kind}:${current.pendingApproval.detail}`,
          askTs: typeof current.pendingApproval.askTs === "number" ? current.pendingApproval.askTs : current.approvalSince,
          // #178: set while a press on this exact prompt is awaiting
          // confirmation; the mailbox refuses a second decision on it until
          // the watch settles (NOT CONFIRMED takes the marker off).
          ...(current.pendingApproval.pressedAt ? { pressedAt: current.pendingApproval.pressedAt } : {}),
        }));
      } catch {}
      recordPromptFile();
    }
    // #189: a NOT APPLIED decision names what is waiting NOW, so the decider
    // can re-decide at once instead of waiting for the next alert or guessing.
    // The prompt text is truncated exactly as the approval alerts truncate it
    // (detail.slice(0, 400), see the alert and watchdog builders above).
    function waitingNow189() {
      // v0.7.15 A3: never a bare "nothing is waiting". When no in-flight
      // prompt exists but the seat's prompt RECORD does (a Zoo-started
      // task, an interrupt instruction), say the request id could not be
      // matched and list that prompt with its hash and no request id.
      if (!current || !current.pendingApproval) {
        try {
          const rec = JSON.parse(fs.readFileSync(promptFile, "utf8"));
          if (rec && typeof rec.text === "string") {
            const rh = mb.approvalHash(rec.kind, rec.text.slice(`${rec.kind}:`.length));
            return `could not match this request id to a waiting prompt; the prompt visible in this window is a ${rec.kind} approval: ${String(rec.text).slice(`${rec.kind}:`.length, `${rec.kind}:`.length + 400)} (approvalHash ${rh})${rec.requestId ? ` (recorded for request ${rec.requestId})` : " (no request id)"}`;
          }
        } catch { /* no record */ }
        return "nothing is waiting for this seat now";
      }
      const h = mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail);
      return `the prompt waiting now is a ${current.pendingApproval.kind} approval${current.pendingApproval.detail ? `: ${current.pendingApproval.detail.slice(0, 400)}` : ""} (approvalHash ${h})`;
    }
    // #178: settle the press-confirm watch. Called with true when the pressed
    // ask settled — a newer non-ask message with ts > askTs, lastAsk.answered,
    // or taskActive — and with false when AGENT_BRIDGE_PRESS_CONFIRM_MS
    // (default 10 s) passed with no sign the host answered the prompt. The
    // ONE approval-decided note is sent only here, never at press time: a
    // press can report success while the host never runs the command (seen
    // live, #115), so "the task continues" must not be claimed before
    // something settles. On NOT CONFIRMED the record and its hash are kept
    // (the pressedAt marker comes off, so the same hash can decide again) and
    // the note never claims to know why.
    function settlePressConfirm(confirmed, watch) {
      const pc = watch || (current && current.pressConfirm);
      if (!pc) return;
      if (pc.timer) { try { clearTimeout(pc.timer); } catch {} pc.timer = null; }
      // A watch belongs to one request. If that request ended (interrupt,
      // finish) or a new wait took over, there is nothing to report: the
      // INTERRUPTED reply or the new wait's own notes already say what
      // happened. A stale timer must never settle a NEWER request's watch.
      if (!current || current.pressConfirm !== pc) return;
      current.pressConfirm = null;
      if (!confirmed && current.pendingApproval && current.pendingApproval.pressedAt) {
        delete current.pendingApproval.pressedAt;
        recordPendingApproval();
      }
      const what = pc.decision === "approve" ? "APPROVED" : "REJECTED";
      // #181: say what happened to the rejection's reason. Either it was
      // delivered to the worker as the denial's feedback (sendMessage on a
      // tool/command/use_mcp_server ask), or it was not — no reason given, a
      // kind the host answers only by button (browser_action_launch), or no
      // sendMessage on the api — and interrupt with an instruction is the way
      // to redirect the worker then.
      const reasonNote181 = (() => {
        if (pc.decision !== "reject") return "";
        if (!pc.reason) return " No reason was given with the rejection.";
        if (pc.reasonDelivered) return " The reason was delivered to the worker as the rejection's feedback.";
        return ` The reason was NOT delivered to the worker (${pc.reasonNotDeliveredWhy ?? "the host answers this prompt only by button"}); to redirect the worker, use interrupt with an instruction.`;
      })();
      try {
        if (confirmed) {
          // #181: when the note says what happened to the rejection's reason,
          // the decider hears it too (they wrote the reason); otherwise the
          // note stays the requester-only note it always was (#178).
          if (reasonNote181) {
            for (const to of new Set([pc.by, pc.from])) {
              try { mb.sendMessage(ws, SEAT, to, `${SEAT}: your pending approval was ${what} by ${pc.by}${pc.reason ? ` (${pc.reason})` : ""}; press confirmed; the task continues.${reasonNote181}`, { subject: "approval-decided" }); } catch (e) { lostWrite("sendMessage", e); }
            }
          } else {
            for (const to of new Set([pc.by, pc.from])) {
              try { mb.sendMessage(ws, SEAT, to, `${SEAT}: your pending approval was ${what} by ${pc.by}${pc.reason ? ` (${pc.reason})` : ""}; press confirmed; the task continues.`, { subject: "approval-decided" }); } catch (e) { lostWrite("sendMessage", e); }
            }
          }
        } else {
          const note = `${SEAT}: the ${pc.decision} pressed for your request ${pc.requestId} (${what} by ${pc.by}) is PRESS NOT CONFIRMED: the host shows no sign the prompt was answered; it may still be open. The prompt's record is kept, so the same decision (same hash) can be sent again.${reasonNote181}`;
          for (const to of new Set([pc.by, pc.from])) {
            try { mb.sendMessage(ws, SEAT, to, note, { subject: "approval-decided" }); } catch (e) { lostWrite("sendMessage", e); }
          }
          current.approvalNotified = true;
          current.lastApprovalAlertHash = pc.hash;
        }
      } catch {}
      log(`press confirm settled (${confirmed ? "confirmed" : "not confirmed"}) for request ${pc.requestId}`);
    }
    // #178: arm (or re-arm after a swap) the press-confirm timer. stop()
    // clears every timer, so the handover carries the watch without it and
    // the fresh doorbell re-arms it with the remaining window.
    function schedulePressConfirm() {
      if (!current || !current.pressConfirm) return;
      const pc = current.pressConfirm;
      const remaining = Math.max(0, pc.pressedAt + pc.confirmMs - Date.now());
      pc.timer = setTimeout(() => settlePressConfirm(false, pc), remaining);
      A.timers.push(pc.timer);
    }
    async function applyDecision() {
      let dec;
      try { dec = JSON.parse(fs.readFileSync(decisionFile, "utf8")); } catch { return; }
      try { fs.unlinkSync(decisionFile); } catch {}
      // #178: a decision for the prompt a press is already awaiting
      // confirmation on presses nothing again (the mailbox refuses these
      // through the record's pressedAt marker; this catches a decision file
      // written straight to the folder).
      if (current && current.pressConfirm && dec && (dec.requestId === null || (current.msg && dec.requestId === current.msg.id))) {
        log(`decision not applied: a press on request ${dec.requestId} is still awaiting confirmation`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: a press on this prompt is still awaiting its confirmation (request ${dec.requestId}); nothing was pressed again.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      // v0.7.15 A2: a by-seat decision (requestId null) applies to the
      // CURRENT prompt when its hash matches — an interrupt-instruction
      // prompt or a Zoo-started task has no request id to compare.
      const bySeat = dec && dec.requestId === null;
      if (!bySeat && (!current || dec.requestId !== current.msg.id || !current.pendingApproval)) {
        log(`decision not applied: no matching pending approval for request ${dec && dec.requestId}`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: the prompt waiting now is not the one you decided (request ${dec.requestId}, hash ${String(dec.hash).slice(0, 12)}); nothing was pressed. ${waitingNow189()}.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      if (bySeat && (!current || !current.pendingApproval)) {
        log(`by-seat decision not applied: no prompt is waiting in this window`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: could not match this hash to ${SEAT}'s waiting prompt; nothing was pressed. ${waitingNow189()}.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      const hash = String(dec.hash);
      const nowHash = mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail);
      if (hash !== nowHash) {
        log(`decision not applied: prompt changed (had ${hash.slice(0, 12)}, now ${nowHash.slice(0, 12)})`);
        try {
          mb.sendMessage(ws, SEAT, dec.by, `DECISION NOT APPLIED: the prompt waiting now is not the one you decided (request ${dec.requestId}); nothing was pressed. ${waitingNow189()}.`, { subject: "decision-not-applied" });
        } catch {}
        return;
      }
      const pendingText = `${current.pendingApproval.kind}:${current.pendingApproval.detail}`;
      if (mb.ownerOnly && mb.ownerOnly(pendingText, mb.ownerOnlyList(ws))) {
        log(`decision refused: owner-only command pending (${current.pendingApproval.detail.slice(0, 60)})`);
        notifyOwner("owner-only-approval", `Agent Bridge: seat ${SEAT}'s pending approval is an owner-only command and was not pressed: ${current.pendingApproval.detail}`, "Open panel", "agentBridge.status");
        return;
      }
      // #181: a rejection's reason reaches the worker. Observed Zoo 3.97
      // (corpora/vendor/zoo-code/observed/ask-text-answer-3.97.md): while a
      // tool, command or use_mcp_server ask waits, api.sendMessage(text)
      // answers it as messageResponse and the model gets
      // {"status":"denied","feedback":text} plus a say "user_feedback". For
      // browser_action_launch the host drops the text, so the No button stays
      // there. An approve never sends text (the Yes path has no feedback).
      const reason181 = dec.reason ? String(dec.reason) : "";
      const textAnswerable181 = ["tool", "command", "use_mcp_server"].includes(current.pendingApproval.kind);
      const reasonDelivered181 = dec.decision === "reject" && reason181 && textAnswerable181 && typeof api.sendMessage === "function";
      try {
        if (dec.decision === "approve") await api.pressPrimaryButton();
        else if (reasonDelivered181) await api.sendMessage(reason181);
        else await api.pressSecondaryButton();
        log(`${reasonDelivered181 ? `sent the rejection's reason by sendMessage for` : `pressed ${dec.decision} for`} request ${current.msg ? (current.requestId ?? current.msg.id) : "(by seat, no request id)"} (by ${dec.by}, hash ${hash.slice(0, 12)})`);
        // #97 (seen live, 2026-11-01 20:52): the press ends the wait. Clearing
        // waitingSince too stops the approval-notify tick firing a "not
        // captured" alert milliseconds after every press.
        current.waitingSince = null;
        // The press itself suppresses repeat alerts for this same prompt.
        // A changed hash is detected independently and re-arms its alert.
        current.approvalNotified = true;
        current.lastApprovalAlertHash = hash;
        // #180: the press does NOT mark the ask answered. A press can report
        // success while the host never runs the command (seen live, #115),
        // and the alert must still fire then. A newer message or taskActive
        // marks it answered instead.
        // #178: a press is only a claim, so the prompt's record is KEPT
        // (with a pressedAt marker) until something settles it — a newer
        // non-ask message with ts > askTs, lastAsk.answered, or taskActive —
        // and the approval-decided note is sent only then, by
        // settlePressConfirm above.
        current.pendingApproval.pressedAt = Date.now();
        recordPendingApproval();
        // #199: an outside-workspace readFile prompt can never settle. The
        // watch's settle signals — a newer host message, lastAsk.answered or
        // taskActive — all assume the host moves past the prompt; but a tool
        // ask naming a path outside the workspace (readFile /etc/passwd) never
        // does: approving fails the read and rejecting denies the tool, and in
        // neither case does the host emit a newer message or restart the task.
        // The press IS the decision's whole effect there, so the watch would
        // always end PRESS NOT CONFIRMED and falsely tell the decider the
        // prompt may still be open. Such a press is settled as confirmed at
        // once instead.
        const outsideReadFile199 =
          current.pendingApproval.kind === "tool" &&
          /readfile/i.test(current.pendingApproval.detail) &&
          typeof mb.outsideWorkspacePath === "function" &&
          mb.outsideWorkspacePath(ws, current.pendingApproval.detail) !== null;
        current.pressConfirm = {
          requestId: current.msg ? current.msg.id : null,
          hash,
          from: current.msg ? current.msg.from : SEAT,
          by: dec.by,
          decision: dec.decision,
          reason: reason181,
          // #181: carried to settlePressConfirm so the approval-decided note
          // can say what happened to the rejection's reason.
          reasonDelivered: reasonDelivered181,
          ...(dec.decision === "reject" && reason181 && !reasonDelivered181
            ? { reasonNotDeliveredWhy: textAnswerable181 ? "the api has no sendMessage" : "the host drops the text for this prompt kind" }
            : {}),
          askTs: typeof current.pendingApproval.askTs === "number" ? current.pendingApproval.askTs : current.pendingApproval.pressedAt,
          pressedAt: current.pendingApproval.pressedAt,
          confirmMs: Number(process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS || 10000),
        };
        schedulePressConfirm();
        if (outsideReadFile199) settlePressConfirm(true);
      } catch (e) {
        log(`pressing ${dec.decision} failed: ${e && e.message ? e.message : e}`);
      }
    }
    let lastTickError = null;
    on("taskInteractive", (taskId) => {
      if (isTracked(taskId) && !current.waitingSince) current.waitingSince = Date.now();
    });
    const jr = (kind, input) => {
      try { mb.appendJournal(ws, SEAT, { kind, source: "bridge", ...input }); } catch {}
    };
    // #97: the ask kinds whose prompt is a human approval (the same list the
    // message handler records, named once here so every #97 path shares it).
    const APPROVAL_ASKS = ["tool", "command", "use_mcp_server", "browser_action_launch"];
    // #97: record a message (event or ui-log read) as the pending approval.
    // The ask's own ts (epoch ms) is recorded with it: Zoo ui messages carry
    // a ts set when the message is created (observed Zoo 3.91
    // dist/extension.js, corpora/vendor/zoo-code/observed/
    // delegation-events-3.91.md: a say is pushed as {type:"say",...,
    // ts:Date.now()}, and the message event forwards that stored object).
    // Only a non-ask message with a ts GREATER than this askTs may clear the
    // record — partial or not (see the message handler).
    // v0.7.15 A1: a prompt with NO request id (a Zoo-started task or an
    // interrupt instruction) held past AGENT_BRIDGE_APPROVAL_NOTIFY_MS
    // raises an UNMATCHED PROMPT alert to the policy lead (their own
    // message, A6) and an owner notification, quoting the kind, the text
    // truncated as the alerts truncate it (400 chars) and the window
    // state. Once per prompt (by hash).
    let unmatchedPromptHash = null;
    function maybeAlertUnmatchedPrompt() {
      const pending = current ? current.pendingApproval : null;
      if (!pending) return;
      if (current && current.msg) return; // a bridged request has its own alert path
      const hash = mb.approvalHash(pending.kind, pending.detail);
      if (unmatchedPromptHash === hash) return; // once per prompt
      const since = current ? (current.approvalSince ?? current.waitingSince ?? Date.now()) : Date.now();
      const NOTIFY_MS = Number(process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS || 20000);
      const fire = () => {
        if (!current || !current.pendingApproval) return;
        const nowHash = mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail);
        if (nowHash !== hash) return; // the prompt moved on
        unmatchedPromptHash = hash;
        const pol = policyFor(ws) || {};
        const body =
          `UNMATCHED PROMPT: ${product} (seat ${SEAT}) is waiting on a ${pending.kind} approval with NO request id (no bridged request): ` +
          `${pending.detail ? pending.detail.slice(0, 400) : "(no text captured)"} (approvalHash ${hash}). ` +
          `Decide it by seat: the decide tool with seat "${SEAT}", or \`agent-bridge decide seat=${SEAT} approve|reject ${hash} [reason]\`. ` +
          `Window state: ${inboxState()}.`;
        if (pol.lead) {
          try { mb.sendMessage(ws, SEAT, pol.lead, body, { subject: "unmatched-prompt" }); } catch (e) { lostWrite("sendMessage", e); }
        }
        notifyOwner("unmatched-prompt", `Agent Bridge: ${body}`, "Show seat", "agentBridge.status");
        log(`unmatched prompt (${pending.kind}, no request id) alerted`);
      };
      const waited = Date.now() - since;
      if (waited >= NOTIFY_MS) fire();
      else {
        const t = setTimeout(fire, NOTIFY_MS - waited);
        A.timers.push(t);
      }
    }
    function recordApprovalAsk97(message) {
      const wasPending = Boolean(current.pendingApproval);
      current.pendingApproval = {
        kind: message.ask,
        detail: message.text ?? "",
        askTs: typeof message.ts === "number" ? message.ts : Date.now(),
      };
      if (!wasPending) {
        current.approvalSince = Date.now();
        jr("blocked", { ...(current.msg ? { task: current.msg.id } : {}), text: `waiting for a human approval (${message.ask})`, data: { kind: message.ask } });
      }
      recordPendingApproval();
      maybeAlertUnmatchedPrompt();
    }
    // #97 (seen live, 2026-11-01): the message event can miss an approval ask
    // — after a decide-approve the NEXT ask goes unrecorded, and sometimes the
    // first ask of a task does too, while the ask IS the task's last ui
    // message. While a tracked task waits with no pendingApproval, re-read its
    // ui messages through the host API (getTaskUiMessages / getTaskMessages,
    // feature-detected — observed Zoo API, docs/zoo-api-observed.md O8 shows
    // the task's ui messages are loadable per task) and record an
    // approval-kind ask as the last message.
    // NOTE (checked 2026-11-01): the installed Zoo 3.93 extension
    // (dist/extension.js) exposes NEITHER getTaskUiMessages NOR
    // getTaskMessages, so on real Zoo 3.93 this path never runs — it is kept
    // behind the feature check below for a host that does expose one.
    async function recaptureAsk97() {
      if (!current || !current.taskId || current.pendingApproval || current.question) return;
      let msgs;
      try {
        if (typeof api.getTaskUiMessages === "function") msgs = await api.getTaskUiMessages(current.taskId);
        else if (typeof api.getTaskMessages === "function") msgs = await api.getTaskMessages(current.taskId);
      } catch { return; }
      if (!Array.isArray(msgs) || msgs.length === 0) return;
      const last = msgs[msgs.length - 1];
      if (!last || last.type !== "ask" || !APPROVAL_ASKS.includes(last.ask)) return;
      recordApprovalAsk97(last);
      if (!current.waitingSince) current.waitingSince = Date.now();
      log(`recaptured a missed approval ask for task ${current.taskId} from the ui log (${last.ask})`);
    }
    // v0.7.15 A1: the seat prompt record — the window's truth, written for
    // EVERY approval-kind ask in the tracked task, bridged or not. The
    // old approval-<seat>.json only exists while a bridged request is in
    // flight, so a prompt on a Zoo-started task or an interrupt
    // instruction was never visible to decide (the 70-minute stall).
    // prompt-<seat>.json: { kind, text, askTs, requestId?, pressedAt?,
    // seenAt, workspaceRoot } — requestId only when the ask belongs to a
    // tracked bridged request. It is cleared by the same events that
    // clear the in-wait prompt below, and re-written by every path that
    // records or clears pendingApproval.
    const promptFile = path.join(ws, ".agent-bridge", `prompt-${SEAT}.json`);
    function recordPromptFile() {
      const pending = current ? current.pendingApproval : null;
      if (!pending) {
        try { fs.unlinkSync(promptFile); } catch {}
        return;
      }
      try {
        fs.writeFileSync(promptFile, JSON.stringify({
          kind: pending.kind,
          text: `${pending.kind}:${pending.detail}`,
          askTs: typeof pending.askTs === "number" ? pending.askTs : current.approvalSince ?? Date.now(),
          // A1: the request id only when the ask belongs to a tracked
          // bridged request; a Zoo-started task or an interrupt
          // instruction has none.
          ...(current && current.msg ? { requestId: current.msg.id } : {}),
          ...(pending.pressedAt ? { pressedAt: pending.pressedAt } : {}),
          seenAt: Date.now(),
          // A1 review (22 Dec): the window's task workspace root, so the
          // watchdog can raise WORKSPACE WRONG when it is a main checkout.
          workspaceRoot: ws,
        }));
      } catch {}
    }
    on("message", ({ taskId, message }) => {
      if (!current || !isTracked(taskId) || !message) return;
      current.lastAt = Date.now();
      if (current.childTaskId && taskId === current.childTaskId) {
        current.childLastProgressAt = current.lastAt;
        current.childStallNotified = false;
      }
      // #97: an approval-kind ask is recorded even while its text is still
      // streaming (partial) — the ask itself is the wait, and a partial ask
      // was previously ignored outright (one recorded miss).
      const isApprovalAsk = message.type === "ask" && APPROVAL_ASKS.includes(message.ask);
      // #97 follow-up (seen live, 2026-11-01): stallNotified is NOT reset on
      // every message any more — that re-sent the "possibly stuck" lease
      // note on every message while a pendingApproval was wrongly held. It
      // is reset only when pendingApproval is cleared or replaced by a
      // different ask, or when the step really advances with no approval
      // pending (which the lease block below decides).
      // #48: the last non-partial message text seen for the task — the
      // fallback alert names it when no ask was captured.
      if (!message.partial && message.text) current.lastSeenText = String(message.text);
      // #180: track the task's LATEST ask of ANY kind, and whether a newer
      // message has answered it. A command_output ask is NOT an approval —
      // it is the host's "proceed while running" prompt shown while an
      // already-approved command runs; only tool, command, use_mcp_server
      // and browser_action_launch asks need the Yes button (observed Zoo
      // 3.93, corpora/vendor/zoo-code/observed/approve-buttons-3.93.md).
      // The approval-notify tick uses this to stay quiet for such waits.
      // answered is set by any non-ask message with a ts newer than the
      // ask's (the same ts rule that clears pendingApproval), by a press,
      // and by taskActive.
      if (message.type === "ask") {
        current.lastAsk = {
          kind: message.ask,
          ts: typeof message.ts === "number" ? message.ts : Date.now(),
          answered: false,
        };
        if (current.childTaskId && taskId === current.childTaskId) {
          current.childLastProgressAt = Date.now();
          current.childStallNotified = false;
        }
      } else if (current.lastAsk && !current.lastAsk.answered) {
        const msgTs = typeof message.ts === "number" ? message.ts : null;
        if (msgTs !== null && msgTs > current.lastAsk.ts) {
          current.lastAsk.answered = true;
          // #178: the latest ask being answered is a settle for a
          // press-confirm watch on it.
          if (current.pressConfirm) settlePressConfirm(true);
        }
      }
      if (isApprovalAsk) {
        const prev = current.pendingApproval;
        recordApprovalAsk97(message);
        // A different ask replaces the wait — kind, detail AND askTs are
        // rewritten together, so the hash check always sees the current
        // record. The lease note may fire once for the new wait too.
        if (!prev || prev.kind !== current.pendingApproval.kind || prev.detail !== current.pendingApproval.detail) {
          current.stallNotified = false;
          // #193 (seen live, 2026-11-11): a genuinely different ask replaces
          // the wait whether or not the earlier prompt was pressed. The
          // alert latch is re-armed and the wait clock restarted for the NEW
          // prompt, so it gets its own one alert. The old code re-armed only
          // when a PRESSED prompt was replaced; an unpressed one — vanished,
          // or its decision landed NOT APPLIED — left approvalNotified true
          // from the earlier prompt's alert, and the replacement prompt
          // never alerted (the 10-minute watchdog's message named it, so
          // recordApprovalAsk97 had recorded it; only the latch was stale).
          // One alert per prompt still holds: this branch runs only when
          // kind or detail changed, so the same prompt (same hash) seen
          // again never re-alerts.
          current.approvalNotified = false;
          current.waitingSince = Date.now();
          current.approvalSince = Date.now();
          recordPendingApproval();
          // #178: a genuinely NEW ask replaces the pressed one, so the press
          // on the earlier prompt can no longer settle (the host moved on to
          // a different prompt) and the new wait's alert is re-armed.
          if (current.pressConfirm) {
            const pc = current.pressConfirm;
            if (pc.timer) { try { clearTimeout(pc.timer); } catch {} pc.timer = null; }
            current.pressConfirm = null;
            if (prev && prev.pressedAt) delete prev.pressedAt;
            log(`press-confirm watch dropped for request ${current.msg.id}: a different ask (${current.pendingApproval.kind}) replaced the pressed prompt`);
          }
        }
      } else {
        // #97 (v0.7.7, final rule): ANY non-ask message — partial or not —
        // clears the pending approval when its own ts is GREATER than the
        // ask's. The output of a command the host auto-approved starts
        // AFTER the ask, so its ts is newer and it must clear (#29's false
        // alerts were exactly that partial output). A message with ts <=
        // the ask's started BEFORE the ask (Zoo keeps streaming partials of
        // such messages long after the ask was recorded, seen live
        // 2026-11-01 20:52) and never clears it. A message with no ts
        // cannot clear either (fail-safe, logged once per task);
        // taskActive still clears. Zoo ui messages carry a ts (epoch ms)
        // set when the message is created — observed Zoo 3.91
        // dist/extension.js, corpora/vendor/zoo-code/observed/
        // delegation-events-3.91.md ({type:"say",...,ts:Date.now()}, and
        // the message event forwards that stored object). This replaces the
        // press-race time window (AGENT_BRIDGE_PRESS_RACE_MS, 6a3d875):
        // there is no window left to expire.
        if (current.pendingApproval) {
          const msgTs = typeof message.ts === "number" ? message.ts : null;
          const askTs = current.pendingApproval.askTs;
          if (msgTs === null) {
            if (!current.noTsClearLogged) {
              current.noTsClearLogged = true;
              log(`pending approval kept: task ${taskId} message carries no ts, so it cannot clear the recorded ask (#97 fail-safe)`);
            }
          } else if (msgTs <= askTs) {
            log(`pending approval kept: task ${taskId} output predates the recorded ask (ts ${msgTs} <= ask ts ${askTs}, #97)`);
          } else {
            // #178: a newer non-ask message settling the recorded ask also
            // settles a press-confirm watch on it.
            if (current.pressConfirm) settlePressConfirm(true);
            current.pendingApproval = null;
            current.approvalSince = null;
            current.lastApprovalAlertHash = null;
            current.approvalNotified = false;
            current.stallNotified = false; // the wait ended: the lease may note a new one
            recordPendingApproval();
          }
        } else {
          // Progress with no approval pending re-arms the lease note (the
          // lease block below decides whether it is really stalled).
          current.stallNotified = false;
        }
      }
      if (message.type === "say" && message.say === "completion_result") lastText.set(taskId, message.text ?? "");
      if (message.type === "ask" && message.ask === "completion_result" && taskId === current.taskId) finish(lastText.get(taskId) ?? (typeof message.text === "string" && message.text.trim() ? message.text : "(no result text)"));
      // v0.7.15: a followup question is forwarded only for a bridged
      // request — an adopted task (msg null) has no requester to answer it.
      if (message.type === "ask" && message.ask === "followup" && current.msg && !current.question) {
        const q = mb.sendMessage(ws, SEAT, current.msg.from, `${SEAT} (${product}) has a question about your request ${current.msg.id}:\n\n${message.text ?? ""}\n\nReply to THIS message to answer.`, {
          subject: `${SEAT}-question`,
        });
        current.question = q.id;
        log(`forwarded question ${q.id} to ${current.msg.from}`);
      }
    });

    // --- #27: delegation is not an abort ------------------------------------
    const ABORT_GRACE_MS = Number(process.env.AGENT_BRIDGE_ABORT_GRACE_MS || 5000);
    let abortHold = null; // { taskId, timer }
    function clearAbortHold() {
      if (abortHold) { clearTimeout(abortHold.timer); abortHold = null; }
    }
    A.disposers.push(clearAbortHold);
    on("taskAborted", (taskId) => {
      if (!current) return;
      if (taskId === current.childTaskId && current.childTaskId) {
        current.childLastProgressAt = Date.now();
        current.lastAt = Date.now();
        current.childStallNotified = false;
      }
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
      A.timers.push(abortHold.timer);
    });
    on("taskDelegated", (parent, child) => {
      if (!current || parent !== current.taskId) return;
      clearAbortHold();
      current.childTaskId = child;
      current.childStartedAt = Date.now();
      current.childLastProgressAt = Date.now();
      current.childStallNotified = false;
      current.lastAt = current.childStartedAt;
      // v0.7.15: an adopted task's delegation is tracked (progress, stalls)
      // but never reported — there is no requester.
      if (!current.msg) { log(`adopted task ${parent} delegated to subtask ${child}`); return; }
      saveInflight();
      jr("goal", { task: current.msg.id, parent: current.msg.id, refs: [child], text: `delegated subtask ${child} for this request` });
      try {
        mb.sendMessage(ws, SEAT, current.msg.from, `${product} delegated your request ${current.msg.id} to subtask ${child}; waiting for the subtask to finish and the parent to resume.`, { subject: "progress" });
        log(`request ${current.msg.id} delegated to subtask ${child}`);
      } catch (e) {
        log(`progress note failed: ${e && e.message ? e.message : e}`);
      }
    });
    on("taskDelegationCompleted", (parent, child) => {
      if (current && parent === current.taskId) {
        clearAbortHold();
        current.childTaskId = null;
        current.childStartedAt = null;
        current.childLastProgressAt = null;
        current.lastAt = Date.now();
        log(`subtask ${child} completed for request ${current.msg.id}; parent ${parent} resuming`);
      }
    });
    on("taskDelegationResumed", (parent, child) => {
      if (current && parent === current.taskId) {
        current.lastAt = Date.now();
        current.pendingApproval = null;
        current.approvalSince = null;
        current.lastApprovalAlertHash = null;
        current.approvalNotified = false;
        recordPendingApproval();
        log(`parent ${parent} resumed after subtask ${child}`);
      }
    });

    function finish(text) {
      const done = current;
      current = null;
      clearInflight();
      // #120: a finish is terminal — the seat is free for the next request
      // even when the host has not yet emitted its idle events (the state
      // events are advisory; current is the authority).
      state = "idle";
      // v0.7.15: an adopted task (msg null) has no request to reply to.
      if (done && !done.msg) {
        log(`adopted task ${done.taskId ?? "?"} finished: ${String(text).slice(0, 200)}`);
        return;
      }
      if (done) {
        // Preserve the host's terminal lifecycle outcome alongside the atomic
        // reply claim (the reply path writes its own correlated terminal row).
        if (/^ABORTED:/.test(text)) jr("abandoned", { task: done.msg.id, text: text.slice(0, 500) });
        deleteEnvelope(done.msg.id); // #151: terminal state removes its resume envelope
      }
      try {
        const already = mb.transcript(ws, 500).some((m) => m.from === SEAT && m.replyTo === done.msg.id);
        if (already) { log(`${SEAT} already replied to ${done.msg.id}; not sending a second reply`); return; }
      } catch {}
      try {
        mb.replyTo(ws, SEAT, done.msg.id, text, /^ABORTED:/.test(text) ? "abandoned" : "done");
        log(`replied to ${done.msg.from} for ${done.msg.id}`);
      } catch (e) {
        log(`reply failed: ${e.message}`);
      }
    }

    function log(s) {
      out.appendLine(`[${new Date().toISOString()}] [${SEAT}] ${s}`);
    }

    // #108: the watchdog. For each request in flight it tracks the time of
    // the last progress signal — current.lastAt, which every host message
    // and taskActive event resets (the message handler at 'message' below
    // sets it, and so does taskActive). After N minutes with no progress it
    // alerts the LEAD and the issuer once, quoting the waiting prompt and
    // its approvalHash when there is one (so decide can answer it), or the
    // last activity when there isn't; it repeats at most every N×3 minutes.
    // The owner channel (#55) gets it when no lead is live. N comes from
    // policy `watchdog.noProgressMinutes`, default 10.
    const WATCHDOG_MS = () => {
      const pol = (policyFor(ws) || {}).watchdog || {};
      const m = Number(pol.noProgressMinutes ?? 10);
      return (Number.isFinite(m) && m > 0 ? m : 10) * 60_000;
    };
    const watchdogLastAlert = new Map(); // msg id -> ms of the last alert
    function runWatchdog() {
      if (!current) return;
      // v0.7.15: an adopted task has no requester to alert; the prompt wait
      // is covered by the unmatched-prompt alert (A1) and by-seat decide.
      if (!current.msg) return;
      // The same progress definition the lease uses: lastAt is every host
      // event; an answered prompt (question) is progress; a pending approval
      // waits on a human, so its stall is the lease's business, not the
      // watchdog's — but the watchdog still quotes it.
      if (current.question) return;
      const N = WATCHDOG_MS();
      const idleMs = Date.now() - (current.lastAt ?? Date.now());
      if (idleMs <= N) return;
      const lastAlert = watchdogLastAlert.get(current.msg.id) ?? 0;
      if (Date.now() - lastAlert < N * 3) return; // at most every N×3 minutes
      watchdogLastAlert.set(current.msg.id, Date.now());
      const mins = Math.round(idleMs / 60000);
      const hash = current.pendingApproval ? mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail) : undefined;
      const waiting = current.pendingApproval
        ? `waiting on a human approval (${current.pendingApproval.kind})${current.pendingApproval.detail ? `: ${current.pendingApproval.detail.slice(0, 400)}` : ""}${hash ? ` (approvalHash ${hash})` : ""}`
        : current.lastSeenText
          ? `last activity: ${String(current.lastSeenText).slice(0, 400)}`
          : `no host message seen (task ${current.taskId ?? "unknown"})`;
      // v0.7.15 A4: distinct state names — a prompt wait is WAITING FOR A
      // CLICK (with the decide form); anything else with a live request is
      // SILENT AND UNEXPLAINED.
      const state = current.pendingApproval ? "WAITING FOR A CLICK" : "SILENT AND UNEXPLAINED";
      const line = `${SEAT} ${state} for ${mins} min on <${current.msg.id}> (from ${current.msg.from}); ${waiting}. Decide a prompt with: the decide tool, or \`agent-bridge decide ${current.msg.id} approve|reject <hash>\``;
      // The issuer and the lead each get it once per window; the owner
      // channel (#55) gets it when no lead is live.
      try { mb.sendMessage(ws, SEAT, current.msg.from, `${line}. If it should be moving, check on it, cancel it, or answer the prompt.`, { subject: `${SEAT}-watchdog`, ...(hash ? { approvalHash: hash } : {}) }); } catch (e) { lostWrite("sendMessage", e); }
      const pol = policyFor(ws) || {};
      const lead = pol.lead;
      let leadLive = false;
      if (lead) {
        try { leadLive = Boolean(mb.listAgents(ws).find((a) => a.name === lead && a.alive && !a.stale)); } catch {}
        if (leadLive && lead !== current.msg.from) {
          try { mb.sendMessage(ws, SEAT, lead, `${line}. You are the policy lead: interrupt it, or answer the prompt.`, { subject: `${SEAT}-watchdog` }); } catch (e) { lostWrite("sendMessage", e); }
        }
      }
      if (!leadLive) notifyOwner("watchdog-no-progress", `Agent Bridge: ${line}.`, "Show seat", "agentBridge.status");
      log(`watchdog: ${line}`);
    }
    // v0.7.15 A4: the two states with NO current request — IDLE WITH QUEUE
    // and FINISHED AWAITING WORK — checked on the same tick, once per
    // window, routed like every watchdog alert (lead first, owner fallback).
    function runWatchdogNoCurrent() {
      // v0.7.15: "no current" means no current REQUEST. An adopted window
      // task (msg null) with requests waiting IS the IDLE WITH QUEUE state;
      // with nothing waiting the seat is working in its panel, not idle.
      if (current && current.msg) return;
      const N = WATCHDOG_MS();
      const key = "no-current";
      const lastAlert = watchdogLastAlert.get(key) ?? 0;
      if (Date.now() - lastAlert < N * 3) return;
      let waiting = [];
      try { waiting = mb.readInbox(ws, SEAT, { filter: (m) => m.to === SEAT && !m.replyTo && !m.refusal }); } catch {}
      if (current && !current.msg && waiting.length === 0) return;
      const line = waiting.length > 0
        ? `${SEAT} IDLE WITH QUEUE: no request in flight and ${waiting.length} request${waiting.length === 1 ? "" : "s"} waiting; the queue is not moving`
        : `${SEAT} FINISHED AWAITING WORK: no request in flight and an empty inbox`;
      watchdogLastAlert.set(key, Date.now());
      const pol = policyFor(ws) || {};
      const lead = pol.lead;
      let leadLive = false;
      if (lead) {
        try { leadLive = Boolean(mb.listAgents(ws).find((a) => a.name === lead && a.alive && !a.stale)); } catch {}
        if (leadLive) {
          try { mb.sendMessage(ws, SEAT, lead, `${line}. You are the policy lead.`, { subject: `${SEAT}-watchdog` }); } catch (e) { lostWrite("sendMessage", e); }
        }
      }
      // v0.7.15 A4: with no live lead, each WAITING requester gets their own
      // copy (their request is the thing not moving), the owner gets a
      // mailbox message they can read from any seat (to "owner"), and the
      // editor notification fires — the same routing the in-flight
      // watchdog uses.
      if (!leadLive) {
        for (const m of waiting) {
          try { mb.sendMessage(ws, SEAT, m.from, `${line}. Your request ${m.id} is waiting.`, { subject: `${SEAT}-watchdog` }); } catch (e) { lostWrite("sendMessage", e); }
        }
        try { mb.sendMessage(ws, SEAT, "owner", `${line}.`, { subject: `${SEAT}-watchdog` }); } catch (e) { lostWrite("sendMessage", e); }
      }
      if (!leadLive) notifyOwner("watchdog-no-progress", `Agent Bridge: ${line}.`, "Show seat", "agentBridge.status");
      log(`watchdog: ${line}`);
    }
    // v0.7.15 A5: a fresh doorbell heartbeat with no host message and no
    // journal note for watchdog.silentMinutes (default 5, policy-settable)
    // is urgent: a silent-seat alert to the lead and the owner. A
    // prompt-waiting silence is A4's WAITING FOR A CLICK, never this.
    function runSilentSeatWatch() {
      const pol = policyFor(ws) || {};
      const mins5 = Number((pol.watchdog || {}).silentMinutes ?? 5);
      const ms = (Number.isFinite(mins5) && mins5 > 0 ? mins5 : 5) * 60_000;
      if (current && current.pendingApproval) return; // A4 owns prompt waits
      const lastAt = current ? current.lastAt ?? Date.now() : Date.now();
      if (Date.now() - lastAt < ms) return;
      const key = "silent-seat";
      const lastAlert = watchdogLastAlert.get(key) ?? 0;
      if (Date.now() - lastAlert < ms * 3) return;
      watchdogLastAlert.set(key, Date.now());
      const line = `${SEAT} SILENT SEAT: a fresh doorbell heartbeat but no host message and no journal note for ${Math.max(1, Math.round((Date.now() - lastAt) / 60000))} min${current ? ` (${current.msg ? `request ${current.msg.id}` : `window task ${current.taskId ?? "?"}`} in flight)` : ""}`;
      const lead = pol.lead;
      let leadLive = false;
      if (lead) {
        try { leadLive = Boolean(mb.listAgents(ws).find((a) => a.name === lead && a.alive && !a.stale)); } catch {}
        if (leadLive) {
          try { mb.sendMessage(ws, SEAT, lead, `${line}. You are the policy lead: check the seat or reload its window.`, { subject: "silent-seat" }); } catch (e) { lostWrite("sendMessage", e); }
        }
      }
      // A5: urgent — the owner hears it alongside the lead, never only
      // through a lead that may itself be the reason the seat is silent.
      notifyOwner("seat-silent", `Agent Bridge: ${line}.`, "Show seat", "agentBridge.status");
      log(`silent-seat watch: ${line}`);
    }
    // v0.7.15 A1 review (22 Dec): the prompt record's workspace root is a
    // main checkout rather than the seat's own worktree (the 70-minute
    // lead-zoo stall): raise WORKSPACE WRONG to the lead and the owner.
    function runWorkspaceWrongWatch() {
      let rec;
      try { rec = JSON.parse(fs.readFileSync(promptFile, "utf8")); } catch { return; }
      if (!rec || typeof rec.workspaceRoot !== "string") return;
      let layout;
      try { layout = mb.gitLayout ? mb.gitLayout(ws) : null; } catch { return; }
      if (!layout || !layout.main) return;
      let same;
      try { same = typeof mb.containsPath === "function" ? mb.containsPath(rec.workspaceRoot, layout.main) : rec.workspaceRoot === layout.main; } catch { same = rec.workspaceRoot === layout.main; }
      if (!same) return;
      const key = "workspace-wrong";
      const lastAlert = watchdogLastAlert.get(key) ?? 0;
      if (Date.now() - lastAlert < WATCHDOG_MS() * 3) return;
      watchdogLastAlert.set(key, Date.now());
      const line = `WORKSPACE WRONG: seat ${SEAT}'s prompt is waiting in the MAIN CHECKOUT (${rec.workspaceRoot}), not the seat's own worktree; the owner's uncommitted work lives there. Interrupt the task and re-send it pinned to a worktree.`;
      const pol = policyFor(ws) || {};
      const lead = pol.lead;
      let sent = false;
      if (lead) {
        try { mb.sendMessage(ws, SEAT, lead, line, { subject: "workspace-wrong" }); sent = true; } catch (e) { lostWrite("sendMessage", e); }
      }
      if (!sent || !lead) notifyOwner("workspace-wrong", `Agent Bridge: ${line}`, "Show seat", "agentBridge.status");
      log(`workspace-wrong watch: ${line}`);
    }
    // #45: requests held by a live host task. First tick that sees a held
    // request records when; after HELD_NOTICE_MS the requester is told ONCE
    // (heldNotified per message id) that their request is queued.
    const HELD_NOTICE_MS = Number(process.env.AGENT_BRIDGE_HELD_NOTICE_MS || 10 * 60_000);
    const heldSince = new Map(); // msg id -> first-seen ms
    const heldNotified = new Set(); // msg ids already told
    function notifyHeld(openTaskId) {
      let held = [];
      try { held = mb.readInbox(ws, SEAT, { filter: (m) => m.to === SEAT && !m.replyTo && !m.refusal }); } catch { return; }
      const now = Date.now();
      for (const m of held) {
        if (!heldSince.has(m.id)) heldSince.set(m.id, now);
        if (!heldNotified.has(m.id) && now - heldSince.get(m.id) > HELD_NOTICE_MS) {
          heldNotified.add(m.id);
          try {
            mb.sendMessage(ws, SEAT, m.from, `${SEAT} is busy with an open task (${openTaskId ?? "unknown"}) in its panel; your request ${m.id} is queued and will be delivered when the task ends.`, { subject: "queued" });
            log(`request ${m.id} from ${m.from} held by open task ${openTaskId ?? "unknown"}; requester notified`);
          } catch (e) { log(`held notice for ${m.id} failed: ${e.message}`); }
        }
      }
    }

    async function tick() {
      try {
        if (current && current.restored) {
          const ids = [current.taskId, current.childTaskId].filter(Boolean);
          if (ids.some((id) => seenSince.has(id))) current.restored = false;
          else if (ids.every((id) => restoredIdle(id) === true)) {
            const done = current;
            current = null;
            clearInflight();
            const note = `INTERRUPTED: ${product} task ${done.taskId} for your request ${done.msg.id} was not running after the window reload; it remains in ${product}'s task history. Re-send the request to run it again.`;
            try { mb.replyTo(ws, SEAT, done.msg.id, note, "abandoned"); } catch (e) { lostWrite("replyTo", e); }
            notifyOwner("task-interrupted", `Agent Bridge: seat ${SEAT}'s task was interrupted (request ${done.msg.id} released).`, "Show seat", "agentBridge.status");
            log(`released request ${done.msg.id}: task ${done.taskId} not running after reload`);
            return;
          }
        }
        applyInterrupt();
        applyReload();
        if (current) {
          // v0.7.15: an adopted task (msg null) has no message to cancel and
          // no requester to alert; its waits are covered by the prompt
          // record, the unmatched-prompt alert and the by-seat decide.
          if (!current.msg) {
            await applyDecision();
            recaptureAsk97();
            runWatchdog();
            runSilentSeatWatch();
            runWorkspaceWrongWatch();
            // v0.7.15 A4: a window task holds no request, so the queue is
            // not moving — the IDLE WITH QUEUE state.
            runWatchdogNoCurrent();
            return;
          }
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
                const done = current;
                current = null;
                clearInflight();
                if (done) deleteEnvelope(done.msg.id); // #151: cancelled is terminal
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
          await applyDecision();
          // #97: re-read the task's ui messages for a missed approval ask
          // (the live failure: the ask is in the host's own task log but the
          // message event never reached the doorbell). Recaptured here on
          // every periodic check that sees the request waiting with no
          // pendingApproval, and before the not-captured alert below.
          await recaptureAsk97();
          // #108: the watchdog checks progress before the approval wait, so
          // both alerts can quote the same prompt.
          runWatchdog();
          // v0.7.15 A5: the silent-seat and workspace-wrong watches run on
          // the same tick (inside the `current` branch), and the
          // no-current states (A4) run in the else path below.
          runSilentSeatWatch();
          runWorkspaceWrongWatch();
          const APPROVAL_NOTIFY_MS = Number(process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS || 20000);
          const since = current.pendingApproval ? (current.approvalSince ?? current.waitingSince ?? current.lastAt) : current.waitingSince;
          // #180: re-check WHAT is waiting before alerting. The alert is
          // sent only when the task's latest ask (tracked from the message
          // events above) is an approval kind and is still unanswered. A
          // command_output ask — the "proceed while running" prompt of an
          // already-approved command — or an ask a newer message has
          // answered, is not a human approval wait: send nothing and leave
          // approvalNotified false. With no ask captured at all (an
          // interactive wait whose prompt never reached the doorbell), the
          // #48 "not captured" fallback below still fires — that is the
          // #97 regression guard, and recaptureAsk97 above may yet record
          // the ask so the alert carries its hash.
          const askSuppressesAlert = Boolean(
            current.lastAsk && (current.lastAsk.answered || !APPROVAL_ASKS.includes(current.lastAsk.kind))
          );
          const approvalHashNow = current.pendingApproval ? mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail) : undefined;
          const approvalAlertHashChanged = Boolean(current.pendingApproval && current.lastApprovalAlertHash && current.lastApprovalAlertHash !== approvalHashNow);
          if (approvalAlertHashChanged) { current.approvalNotified = false; current.lastApprovalAlertHash = null; }
          const approvalSinceForAlert = since;
          if (approvalSinceForAlert && !current.question && (!current.approvalNotified || approvalAlertHashChanged) && !askSuppressesAlert && Date.now() - approvalSinceForAlert > APPROVAL_NOTIFY_MS) {
            current.approvalNotified = true;
            current.lastApprovalAlertHash = approvalHashNow;
            const hash = current.pendingApproval ? mb.approvalHash(current.pendingApproval.kind, current.pendingApproval.detail) : undefined;
            if (current.pendingApproval && mb.ownerOnly && mb.ownerOnly(`${current.pendingApproval.kind}:${current.pendingApproval.detail}`, mb.ownerOnlyList(ws))) {
              notifyOwner("owner-only-approval", `Agent Bridge: seat ${SEAT} is waiting on an owner-only command the bridge will not press: ${current.pendingApproval.detail}`, "Open panel", "agentBridge.status");
            }
            const what = current.pendingApproval
              ? `a human approval click (${current.pendingApproval.kind})${current.pendingApproval.detail ? `:\n\n${current.pendingApproval.detail}` : ""}`
              : // #48: never a bare "a human action in the panel". Say the
                // prompt was not captured, name the task and the last message.
                `a human action in the ${product} panel, but the exact prompt was not captured (task ${current.taskId ?? "unknown"}${
                  current.lastSeenText ? `; last message seen: ${String(current.lastSeenText).slice(0, 600)}` : "; no message seen for this task"
                })`;
            const decideHow = hash ? `\n\nTo decide it through the bridge (issuer or lead only): the decide tool, or \`agent-bridge decide ${current.msg.id} approve|reject ${hash} [reason]\`.` : "";
            const alertText = `${product} is waiting for ${what}${decideHow}\n\n(on your request ${current.msg.id})`;
            const lead = (policyFor(ws) || {}).lead;
            mb.sendMessage(ws, SEAT, current.msg.from, alertText, { subject: `${SEAT}-approval`, ...(hash ? { approvalHash: hash } : {}) });
            // v0.7.15 A6: the lead gets their OWN message whenever the
            // issuer is not the lead. No cc as well, or the lead gets every
            // alert twice (#218).
            if (lead && lead !== current.msg.from) {
              try { mb.sendMessage(ws, SEAT, lead, alertText, { subject: `${SEAT}-approval`, ...(hash ? { approvalHash: hash } : {}) }); } catch (e) { lostWrite("sendMessage", e); }
            }
            notifyOwner("approval-pending", `Agent Bridge: ${product} (seat ${SEAT}) is waiting for ${what}`, "Open panel", "agentBridge.status");
            log(`approval wait notified to ${current.msg.from}`);
          }
          if (current.childTaskId) {
            const stallConfig = (policyFor(ws) || {}).subtasks || {};
            const stallMinutes = Number(stallConfig.stallMinutes);
            const childProgressAt = current.childLastProgressAt ?? current.childStartedAt ?? Date.now();
            const childIdleMs = Date.now() - childProgressAt;
            if (Number.isFinite(stallMinutes) && stallMinutes > 0 && childIdleMs >= stallMinutes * 60_000 && !current.childStallNotified) {
              current.childStallNotified = true;
              const lead = (policyFor(ws) || {}).lead;
              const alert = `${SEAT} delegated subtask ${current.childTaskId} for parent request ${current.msg.id} has made no progress for ${Math.round(childIdleMs / 60_000)} min. It can be interrupted with the interrupt tool; optionally include an instruction to run next.`;
              if (lead) {
                try { mb.sendMessage(ws, SEAT, lead, alert, { subject: "subtask-stalled" }); } catch (e) { log(`subtask-stalled alert failed: ${e && e.message ? e.message : e}`); }
              } else notifyOwner("subtask-stalled", `Agent Bridge: ${alert}`, "Show seat", "agentBridge.status");
            }
          }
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
            } else if (!stalled && !current.pendingApproval) {
              // #97 follow-up: only a real step advance with NO approval
              // pending re-arms the lease note. While a wait is pending,
              // stallNotified is reset only by the message handler when the
              // wait is cleared or replaced by a different ask.
              current.stallNotified = false;
            }
          }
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
        let setAside = null;
        if (!(stackEmpty() || state === "idle")) {
          const top = topTask();
          if (restoredIdle(top) !== true) {
            // #45: a live host task holds delivery. Tell each waiting
            // requester ONCE, after a grace period, that their request is
            // queued behind the open task — never silently.
            notifyHeld(top);
            return;
          }
          setAside = top;
        }
        const broadcasts = mb.readInbox(ws, SEAT, { ack: true, filter: (m) => m.to !== SEAT });
        for (const b of broadcasts) log(`broadcast from ${b.from} noted, not a task: ${b.body.slice(0, 120)}`);
        // #120: while a startNewTask await is in flight, do not dispatch a
        // second request — it stays queued until the dispatched task's life
        // ends (finish/abandon releases the seat, then a later tick takes it).
        if (dispatching) return;
        const next = mb.readInbox(ws, SEAT, { filter: (m) => m.to === SEAT && !m.replyTo && !m.refusal })[0];
        if (!next) {
          // v0.7.15 A4: no current request — IDLE WITH QUEUE or FINISHED
          // AWAITING WORK, once per window.
          runWatchdogNoCurrent();
          return;
        }
        mb.readInbox(ws, SEAT, { ack: true, filter: (m) => m.id === next.id });
        // v0.7.1 #98 (P0, data loss): refuse a worker task whose request
        // names the MAIN checkout of a git repo as its working folder, when
        // the policy lets workers touch git at all. The incidents of
        // 2026-10-31: a worker in the same window ran `git reset` in the main
        // checkout and discarded the owner's uncommitted work. The main
        // checkout is `git worktree list`'s first entry — git's own
        // definition, never a guess. A request that names a WORKTREE instead
        // (even one inside the main folder, like dev/ab-wt-*) is pinned to
        // it below, never refused. Refusals are audited and the requester is
        // told to name the worktree instead.
        const layout98 = mb.gitLayout ? mb.gitLayout(ws) : null;
        let pin98 = null; // the worktree the request names, when it names one
        let pinMain98 = layout98 ? layout98.main : null; // that worktree's own main checkout
        if (layout98) {
          // The policy read here is the same file the worker instructions
          // come from below; unset git means "not none", so the guard holds.
          let pol98WorkerGit;
          try {
            const pr98 = mb.loadPolicy(ws);
            pol98WorkerGit = pr98.error ? undefined : (pr98.policy?.workers?.git ?? undefined);
          } catch { pol98WorkerGit = undefined; }
          // #98 on Windows: the mailbox matcher also resolves short names and separators.
          const has98 = typeof mb.containsPath === "function" ? mb.containsPath : containsPath98;
          const namesMain = has98(next.body, layout98.main);
          const namedWorktree = layout98.worktrees.find((w) => w !== layout98.main && has98(next.body, w));
          // #135: a worktree of a NESTED clone inside the workspace is not in
          // the workspace repo's list; git resolves it to its own repo.
          const nested135 = !namedWorktree && typeof mb.namedWorktree === "function" ? mb.namedWorktree(next.body, ws) : null;
          if (namedWorktree) {
            pin98 = namedWorktree;
          } else if (nested135) {
            pin98 = nested135.worktree;
            pinMain98 = nested135.main;
          } else if (namesMain && pol98WorkerGit !== "none") {
            try {
              mb.replyTo(ws, SEAT, next.id,
                `REFUSED (#98): your request to ${SEAT} names the main checkout (${layout98.main}) as its working folder; a worker task never runs there, because the owner's uncommitted work lives in it. ` +
                `Name the worker's own worktree instead (git worktree list shows them). The request was not started.`);
            } catch {}
            try {
              mb.appendAudit(ws, { event: "task-refused-main-checkout", seat: SEAT, pid: process.pid, messageId: next.id, main: layout98.main, from: next.from });
            } catch {}
            log(`refused request ${next.id}: it names the main checkout ${layout98.main} as its working folder (#98)`);
            return;
          }
        }
        const policyResult = mb.loadPolicy(ws);
        const pol = policyResult.error ? undefined : policyResult.policy;
        if (policyResult.error) log(`policy.json invalid, using default instructions: ${policyResult.error}`);
        const instructions = mb.workerInstructions(pol, SEAT);
        const where = pol && pol.workspace ? `${ws} (workspace "${pol.workspace}")` : ws;
        // v0.7.1 #98: the request named a worktree — pin the task to it. The
        // host's terminal default folder is the main checkout when the worker
        // shares its window, which is how the 2026-10-31 data loss happened;
        // the pin states the worktree AND the main checkout it must never run
        // in, so the model cannot read "work in the workspace" as permission
        // to run git in the main folder.
        // #135: a nested clone's worktree has two main checkouts to stay out
        // of — the workspace's (the owner's uncommitted work) and the clone's.
        const mains98 = pin98 && pinMain98 !== layout98.main
          ? `the main checkouts (${layout98.main} and ${pinMain98})`
          : `the main checkout (${pinMain98})`;
        const pin98Text = pin98
          ? `WORKTREE PIN: work in ${pin98} — that is this task's folder, for every command and file edit. Never work in, or run git in, ${mains98}; the owner's uncommitted work lives there. `
          : "";
        // #95: every worker task preamble points at the generated GUIDE — the
        // workspace's tools (the board), the rules and the ADLC process — so a
        // new worker knows what the workspace has and how to work in it.
        const guideNote = fs.existsSync(path.join(ws, ".agent-bridge", "GUIDE.md"))
          ? `Read .agent-bridge/GUIDE.md first: this workspace's tools (the backlog board), the rules and the ADLC process. `
          : "";
        const text =
          `${youAre()}\n\n` +
          `This request was sent to you, ${SEAT}, by the seat ${next.from}${next.fromHandle ? ` (handle ${next.fromHandle})` : ""} via agent-bridge (message id ${next.id}). ` +
          `${next.from} is another agent, not you. ` +
          `Work in ${where}. ${instructions} ${pin98Text}${guideNote}` +
          `Finish with attempt_completion containing the full result — it is delivered back automatically, ` +
          `so do NOT call the agent-bridge reply tool for this request.\n\n${next.body}`;
        const repaired = ensureAlwaysAllow(host);
        if (repaired.length) log(`restored alwaysAllow for agent-bridge tools: ${repaired.join(", ")}`);
        current = { msg: next, taskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false, waitingSince: null };
        state = "busy";
        // #62 (v070 brief): apply the effective command list — the owner's
        // approved shared list (extension/worker-commands.json) merged with
        // this workspace's own policy additions — through startNewTask's
        // configuration, never setConfiguration (which re-saves the provider
        // profile; corpora/vendor/zoo-code/observed/command-policy-3.91.md).
        // Only in a workspace whose bridge provides decide (rulebook §1) and
        // whose policy has command lists. v0.7.7 (#62): ONE hash — the
        // effective list's — is both recorded (applied-commands-<seat>.json,
        // which doctor compares against the same effective hash) and compared
        // (appliedCommandsHash, this doorbell lifetime's). Before, the skip
        // compared the POLICY hash with the recorded EFFECTIVE hash (never
        // equal), and the record on disk outlived the reload that drops the
        // worker's in-memory list, so a reloaded worker never got it back.
        const appliedFile = path.join(ws, ".agent-bridge", `applied-commands-${SEAT}.json`);
        let cmdHash;
        let configuration = {};
        if (mb.commandsHash(pol) && workspaceHasDecide()) {
          try {
            const shared = mb.loadApprovedCommands(__dirname);
            const eff = mb.effectiveCommands(shared, pol.workers.commands);
            cmdHash = createHash("sha256").update(JSON.stringify({ allow: eff.allow, deny: eff.deny })).digest("hex");
            if (cmdHash !== appliedCommandsHash) configuration = { allowedCommands: eff.allow, deniedCommands: eff.deny };
          } catch (e) { log(`approved worker commands not applied: ${e && e.message ? e.message : e}`); }
        }
        // #151: the envelope is written (atomically, once) BEFORE the task
        // starts, so a reload before startNewTask returns can still replay
        // the exact prompt. A failed envelope write fails the dispatch: no
        // task, and the start-failure ERROR reply (the tick's own catch).
        try {
          writeEnvelope(next.id, {
            from: next.from,
            seat: SEAT,
            text,
            ...(pin98 ? { worktree: pin98 } : {}),
            ...(pin98 ? { worktreeMain: pinMain98 } : {}),
            ...(configuration && (configuration.allowedCommands || configuration.deniedCommands) ? { commandSettings: configuration } : {}),
          });
        } catch (e) {
          throw new Error(`could not persist the request envelope: ${e && e.message ? e.message : e}`);
        }
        // #120: the dispatching flag gates the tick's dispatch branch and
        // isIdle across exactly this await (current is null only here).
        dispatching = true;
        dispatchingSince = Date.now();
        try {
          current.taskId = await api.startNewTask({ configuration, text });
        } finally {
          dispatching = false;
          dispatchingSince = null;
        }
        saveInflight();
        jr("step", { task: next.id, text: `${product} task ${current.taskId} started` });
        log(`started ${product} task ${current.taskId} for ${next.from} message ${next.id}`);
        if (configuration.allowedCommands) {
          appliedCommandsHash = cmdHash;
          try {
            fs.writeFileSync(appliedFile, JSON.stringify({ hash: cmdHash, at: new Date().toISOString(), appliedThisStart: true }) + "\n");
            mb.appendAudit(ws, { event: "command-policy-applied", seat: SEAT, hash: cmdHash, allow: configuration.allowedCommands.length, deny: configuration.deniedCommands.length });
            mb.sendMessage(ws, SEAT, "*", `COMMAND POLICY APPLIED to ${SEAT} (${product}): ${configuration.allowedCommands.length} allowed, ${configuration.deniedCommands.length} denied (effective list ${cmdHash.slice(0, 8)})`, { subject: "command-policy" });
            log(`applied the effective command list ${cmdHash.slice(0, 8)} to ${product}`);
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
        if (msg !== lastTickError) {
          lastTickError = msg;
          try { mb.sendMessage(ws, SEAT, "*", `DOORBELL ERROR ${SEAT} (${product}): ${msg}`, { subject: "doorbell-error" }); } catch (e) { lostWrite("sendMessage", e); }
          notifyOwner("task-blocked", `Agent Bridge: seat ${SEAT} is blocked: ${msg}`, "Show seat", "agentBridge.status");
        }
        if (current && !current.taskId) {
          clearInflight();
          try { mb.replyTo(ws, SEAT, current.msg.id, `ERROR: could not start a ${product} task: ${e.message}`); } catch (e) { lostWrite("replyTo", e); }
          current = null;
        }
      }
    }

    // --- Restore an in-flight request left behind by a window reload ---
    async function restoreInflight() {
      // #151: first the start-up sweep — envelopes with no in-flight marker
      // are stale evidence of requests this seat will never run again.
      try { sweepRequests(); } catch (e) { log(`request envelope sweep failed: ${e && e.message ? e.message : e}`); }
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
        approvalNotified: true,
        waitingSince: null,
        restored: true,
      };
      log(`restored in-flight request ${msg.id} (${product} task ${saved.taskId}) after reload`);

      try {
        const stackNow = api.getCurrentTaskStack() ?? [];
        if (stackNow.includes(saved.taskId) || (saved.childTaskId && stackNow.includes(saved.childTaskId))) return;
      } catch {}

      const inHistory = async () => {
        try {
          if (typeof api.isTaskInHistory === "function") return await api.isTaskInHistory(saved.taskId);
        } catch {}
        try {
          if (typeof api.getTaskHistoryItem === "function") return (await api.getTaskHistoryItem(saved.taskId)) !== undefined;
        } catch {}
        return undefined;
      };
      const known = await inHistory();
      if (known === false) {
        let workStarted = false;
        try {
          const entries = (await import(pathToFileURL(path.join(__dirname, "journal.mjs")).href)).readJournal(ws, SEAT).entries;
          workStarted = entries.some((e) => e.task === saved.msgId && e.kind !== "goal");
        } catch {}
        if (!workStarted) {
          current = null;
          clearInflight();
          deleteEnvelope(msg.id); // #151: cleared-stale is a terminal outcome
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
      if (known === undefined) {
        const done = current;
        current = null;
        clearInflight();
        deleteEnvelope(msg.id); // #151: released-unknown is a terminal outcome
        try { mb.replyTo(ws, SEAT, done.msg.id, `INTERRUPTED: ${product} task ${done.taskId} for your request ${done.msg.id} is not open after the window reload, and ${product} cannot say whether it finished. Re-send the request to run it again.`, "abandoned"); } catch (e) { lostWrite("replyTo", e); }
        notifyOwner("task-interrupted", `Agent Bridge: seat ${SEAT}'s task was interrupted (request ${done.msg.id} released).`, "Show seat", "agentBridge.status");
        log(`released request ${done.msg.id}: task ${done.taskId} not open and its history is unknown`);
        return;
      }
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
      try {
        // #151: the resume keeps the interruption note and the journal
        // progress, and — when the request has an envelope — embeds its text,
        // the exact prompt the task started with, intact: note, then the
        // envelope text, then the journal summary. Requests from before
        // v0.7.12 (no envelope) keep today's journal-summary resume.
        const resumedNote = `You were interrupted; continue from here.`;
        let summary = "";
        try {
          const read = mb.readForResume ? mb.readForResume(ws, SEAT) : { entries: [] };
          summary = mb.buildResume ? mb.buildResume(read.entries, { task: saved.msgId }) : "";
        } catch {}
        const progress = summary || `Continue the request you were working on (message ${saved.msgId}).`;
        const envelope = readEnvelope(saved.msgId);
        const text = envelope && typeof envelope.text === "string" && envelope.text.trim()
          ? `${resumedNote}\n\n${envelope.text}\n\n${progress}`
          : `${resumedNote}\n\n${progress}`;
        for (let i = 0; i < 300; i++) {
          const stack = api.getCurrentTaskStack() ?? [];
          if (stack.length === 0) break;
          if (stack.includes(saved.taskId) || (saved.childTaskId && stack.includes(saved.childTaskId))) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        const done = current;
        current = null;
        // #120: the inflight marker is NOT cleared here — it is rewritten by
        // saveInflight() once the resumed task starts, and a resume whose
        // startNewTask throws twice leaves the marker (with the original
        // request's msgId) in place while the envelope is deleted, so the
        // terminal state is inspectable and a later life sees the request
        // already answered (INTERRUPTED) rather than silently gone.
        // #120 (v0.7.12 Part B): the resume-throw path. A startNewTask that
        // throws is RETRIED once after 5 s (a transient host hiccup); if it
        // throws again the requester gets INTERRUPTED and the envelope is
        // deleted — a terminal outcome. The old fallback ("finished task …
        // while the bridge was restarting") is gone: a request whose task
        // never started must never be reported as finished.
        dispatching = true;
        dispatchingSince = Date.now();
        let newTaskId;
        try {
          try {
            newTaskId = await api.startNewTask({ text });
          } catch (first) {
            log(`auto-resume startNewTask threw (${first && first.message ? first.message : first}); retrying once in 5 s`);
            await new Promise((r) => setTimeout(r, 5000));
            newTaskId = await api.startNewTask({ text });
          }
        } catch (second) {
          // Both attempts failed: INTERRUPTED, terminal. current is already
          // null and the inflight marker already cleared; delete the envelope
          // so the request can never be resumed or swept into another life.
          log(`auto-resume failed twice (${second && second.message ? second.message : second}); replying INTERRUPTED`);
          deleteEnvelope(done.msg.id);
          jr("abandoned", { task: done.msg.id, text: `auto-resume failed: startNewTask threw twice (${String(second && second.message ? second.message : second).slice(0, 200)})`.slice(0, 500) });
          try {
            mb.replyTo(ws, SEAT, done.msg.id, `INTERRUPTED: ${product} could not resume your request ${done.msg.id} after the reload (startNewTask failed twice: ${second && second.message ? second.message : second}); no task was started. Re-send the request to run it again.`, "abandoned");
          } catch {}
          return;
        } finally {
          dispatching = false;
          dispatchingSince = null;
        }
        try {
          mb.sendMessage(ws, SEAT, done.msg.from, `RESUMED ${done.msg.id}: the ${product} task was interrupted by a reload; a new task (${newTaskId}) continues it from the journal summary.`, { subject: "resumed" });
        } catch {}
        current = { msg: done.msg, taskId: newTaskId, childTaskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false, waitingSince: null };
        state = "busy";
        saveInflight();
        log(`auto-resumed request ${done.msg.id} as task ${newTaskId} from the journal summary`);
      } catch (e) {
        log(`auto-resume failed: ${e && e.message ? e.message : e}`);
        // #120: never "finished". A resume that could not even build its
        // prompt releases the request as INTERRUPTED, terminal.
        const done2 = current;
        current = null;
        clearInflight();
        if (done2) {
          deleteEnvelope(done2.msg.id);
          jr("abandoned", { task: done2.msg.id, text: `auto-resume failed: ${String(e && e.message ? e.message : e).slice(0, 300)}`.slice(0, 500) });
          try {
            mb.replyTo(ws, SEAT, done2.msg.id, `INTERRUPTED: ${product} could not resume your request ${done2.msg.id} after the reload (${e && e.message ? e.message : e}); no task was started. Re-send the request to run it again.`, "abandoned");
          } catch {}
        }
      }
    }

    /** Task 13: the seat's handover for a swap (its in-flight request and waits). */
    function handoverOut() {
      // v0.7.15: an adopted task has no bridged request to hand over — the
      // next doorbell re-adopts it from its own taskActive.
      if (!current || !current.msg) return {};
      // #178: the watch's timer does not survive stop(); the state does.
      const pressConfirm = current.pressConfirm ? { ...current.pressConfirm, timer: undefined } : undefined;
      return {
        current: {
          msgId: current.msg.id,
          taskId: current.taskId,
          ...(current.childTaskId ? { childTaskId: current.childTaskId } : {}),
          ...(current.waitingSince != null ? { waitingSince: current.waitingSince } : {}),
          ...(current.question ? { question: current.question } : {}),
          ...(current.pendingApproval ? { pendingApproval: current.pendingApproval } : {}),
          ...(current.lastApprovalAlertHash ? { lastApprovalAlertHash: current.lastApprovalAlertHash } : {}),
          ...(current.childStartedAt ? { childStartedAt: current.childStartedAt } : {}),
          ...(current.childLastProgressAt ? { childLastProgressAt: current.childLastProgressAt } : {}),
          ...(current.childStallNotified ? { childStallNotified: true } : {}),
          ...(current.approvalSince != null ? { approvalSince: current.approvalSince } : {}),
          ...(current.lastAt != null ? { lastAt: current.lastAt } : {}),
          ...(pressConfirm ? { pressConfirm } : {}),
          ...(current.lastApprovalAlertHash ? { lastApprovalAlertHash: current.lastApprovalAlertHash } : {}),
          ...(current.childStartedAt ? { childStartedAt: current.childStartedAt } : {}),
          ...(current.childLastProgressAt ? { childLastProgressAt: current.childLastProgressAt } : {}),
          ...(current.childStallNotified ? { childStallNotified: true } : {}),
        },
      };
    }

    return {
      seat: SEAT,
      host,
      product,
      tick,
      restoreInflight,
      handoverOut,
      beat: () => {
        try { mb.heartbeat(ws, SEAT, { ...refreshIdentity(), beatEveryMs: BEAT_MS, inbox: inboxState(), ...(inflightInfo() ? { inflight: inflightInfo() } : {}) }); }
        catch (e) { log(`heartbeat failed: ${e && e.message ? e.message : e}`); }
        // #84 part 2: the doorbell's OWN heartbeat, separate from the MCP seat
        // record — the extension host's pid, this window (vscode.env.sessionId,
        // vendored vscode-api.d.ts.md:10795-10799) and a timestamp. Only this
        // record proves the seat has a live doorbell; an MCP-only seat must
        // show "doorbell idle" in agents and doctor.
        try { mb.beatDoorbell(ws, SEAT, windowId); }
        catch (e) { log(`doorbell heartbeat failed: ${e && e.message ? e.message : e}`); }
      },
      inboxState,
      announce: () => {
        try { mb.heartbeat(ws, SEAT, { ...refreshIdentity(), beatEveryMs: BEAT_MS, inbox: inboxState(), ...(inflightInfo() ? { inflight: inflightInfo() } : {}) }); } catch {}
        try {
          mb.sendMessage(ws, SEAT, "*", `BRIDGE UP: ${product} (seat ${SEAT}) is reachable via agent-bridge in this workspace. Use ask/send to '${SEAT}'.`, { subject: "bridge-up" });
        } catch (e) { log(`announce failed: ${e.message}`); }
      },
      // #54 (the v0.6.2 liveness rule, now in the doorbell's own signal): a
      // task restored into the panel that is not running (no host event since
      // activation, restored-idle by the host's history) does not make this
      // seat busy. waitIdle — and the v0.7.0 doorbell-only hot swap — must not
      // be blocked by the very bug an update fixes.
      // #120: isIdle is false while a startNewTask await is in flight — the
      // seat is committed to starting that task, not free for a swap/reload.
      isIdle: () => !dispatching && !current && (stackEmpty() || state === "idle" || restoredIdle(topTask()) === true),
      // v0.7.1 #88 (b): this seat's approval-blocked state for waitIdle —
      // { seat, blockedForMs } while its ONLY open task waits on an unchanged
      // approval prompt, else null.
      approvalBlock: () => {
        if (!current || !current.pendingApproval) return null;
        const since = current.approvalSince ?? current.waitingSince ?? null;
        if (!since) return null;
        return { seat: SEAT, blockedForMs: Date.now() - since };
      },
      // #62 (v070 brief): snapshot the decide state before the alwaysAllow repair.
      snapshotDecide: () => { workspaceHasDecide(); },
    };
  }

  startUpdater(A, context, { ws, doorbells, mb, hostsMod });

  A.subs.push(
    registerCommandOnce(A, "agentBridge.status", () => {
      const agents = mb.listAgents(ws).map((a) => `${a.name} (last seen ${a.lastSeen})`).join(", ");
      const busy = doorbells.filter((d) => !d.isIdle()).map((d) => d.seat);
      vscode.window.showInformationMessage(`Agent bridge: ${busy.length ? `working: ${busy.join(", ")}` : "all doorbells idle — ready"} · agents: ${agents}`);
    }),
  );

  // #62 (v070 brief): snapshot each workspace's decide state BEFORE the
  // alwaysAllow repair re-adds every shipped tool — the gate must read what
  // the workspace's bridge actually provides, not what we repair it to.
  for (const d of doorbells) d.snapshotDecide();
  for (const host of new Set(matched.map((m) => m.host))) {
    const repairedAtStart = ensureAlwaysAllow(host);
    if (repairedAtStart.length) out.appendLine(`restored alwaysAllow for agent-bridge tools in ${host.mcpConfig.path}: ${repairedAtStart.join(", ")}`);
  }

  // Restore requests orphaned by a reload — unless the handover already
  // re-attached this seat's request (Task 13: a swap re-attaches, it does not
  // re-restore).
  for (const d of doorbells) {
    if (handover?.seats?.[d.seat]?.current) continue;
    d.restoreInflight().catch((e) => out.appendLine(`[${d.seat}] inflight restore failed: ${e && e.message ? e.message : e}`));
  }

  for (const d of doorbells) d.announce();
  out.appendLine(`active for ${ws} (${doorbells.length} doorbell(s): ${doorbells.map((d) => `${d.seat} (${d.host.id})`).join(", ")})`);
  const timer = setInterval(async () => {
    for (const d of doorbells) await d.tick();
  }, 1000);
  const beatTimer = setInterval(() => { for (const d of doorbells) d.beat(); }, BEAT_MS);
  A.timers.push(timer, beatTimer);
  // #55: a seat going STALE (missing its own heartbeats) is owner-level.
  const staleTimer = setInterval(() => {
    try {
      for (const a of mb.listAgents(ws)) {
        if (a.stale) notifyOwner("seat-stale", `Agent Bridge: seat ${a.name} went STALE (missed its own heartbeats).`, "Show seat", "agentBridge.status");
      }
    } catch {}
  }, BEAT_MS * 2);
  A.timers.push(staleTimer);
}

/**
 * Stop the live doorbell generation: clear its timers, run its disposers,
 * dispose its command subscriptions, remove every listener it added on the
 * host APIs, stop its updater — and return the handover (per-seat in-flight
 * state) for the next start(). Safe to call twice; {seats:{}} when idle.
 * All teardown is synchronous; the promise is for the plan's interface.
 * @returns {Promise<Handover>}
 */
async function stop() {
  const A = active;
  active = null;
  if (!A) return { seats: {} };
  const handover = { seats: {} };
  try {
    for (const d of A.doorbells ?? []) {
      try { handover.seats[d.seat] = d.handoverOut(); } catch {}
    }
  } catch {}
  for (const t of A.timers.splice(0)) { try { clearTimeout(t); } catch {} try { clearInterval(t); } catch {} }
  for (const d of A.disposers.splice(0)) { try { d(); } catch {} }
  for (const remove of A.listeners.splice(0)) { try { remove(); } catch {} }
  for (const s of A.subs.splice(0)) { try { s.dispose?.(); } catch {} }
  try { A.updater?.stop(); } catch {}
  return handover;
}

// #45: how often each doorbell beats; seats missing several of their own beats show as stale.
const BEAT_MS = Number(process.env.AGENT_BRIDGE_BEAT_MS || 5000);

// --- Self-updater: follow release tags on the bridge's git remote ---------
// E (v0.6.0, #30/#31 interim): the updater schedules itself with backoff after
// failures and the normal interval otherwise; it broadcasts UPDATE FAILED /
// DEFERRED / APPLIED through the mailbox; and after a successful swap it
// reloads the window without a prompt when every doorbell host is idle (the
// prompt stays behind the agentBridge.update.confirmReload setting).
// #57: started on every activation path, including a window that attaches to
// no workspace (none configured, or ambiguous). With no mailbox it broadcasts
// nothing and records why in its state file.
function startUpdater(A, context, { ws, doorbells, mb, hostsMod, attachNote }) {
  const out = A.ctx.out;
  const attached = Boolean(ws) && doorbells.length > 0;
  const { Updater, defaultHome, runtimeHome } = require("./updater.js");
  // v0.6.8 (#53, spec 2026-10-25 §11): the updater runs per workspace. When a
  // workspace is attached, the runtime is <ws>/.agent-bridge/runtime/<version>;
  // the extension itself (this file) is the one thing still loaded from the
  // editor's own extension dir, which the host requires per user.
  // v0.7.3 #102/#103: the legacy home install (~/.agent-bridge) is RETIRED —
  // never a fallback. A workspace whose runtime folder is missing gets no
  // updater until doctor --fix installs the runtime from a release tag (the
  // editor shim is the one per-user piece left, and it only loads this
  // doorbell from the workspace runtime).
  let home;
  if (ws) {
    const installed = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version; } catch { return null; }
    })();
    home = process.env.AGENT_BRIDGE_HOME || (installed ? runtimeHome(ws, installed) : defaultHome());
  } else {
    home = process.env.AGENT_BRIDGE_HOME || defaultHome();
  }
  // v0.7.0 Task 14: the seats whose only busy signal is a host hook (Claude
  // Code: UserPromptSubmit/Stop markers in the journal, Task 3's seatBusy).
  // A window reload must wait for them too — the v0.6.0 gap where a reload
  // could interrupt a Claude turn. The seats come from the registry's
  // hook-capable hosts, never a literal.
  // v0.7.1 #88 (b): the seats whose only open task is blocked on an approval
  // prompt, with how long that prompt has been unchanged. Feeds waitIdle's
  // deadlock breaker: after reloadBlockedAfterMs such a seat is reloadable.
  const approvalBlockedSeats = () => {
    const out2 = [];
    for (const d of doorbells) {
      const info = d.approvalBlock?.();
      if (info) out2.push(info);
    }
    return out2;
  };
  const hookSeatsBusy = () => {
    try {
      if (!ws || !journalMod?.seatBusy) return [];
      const seats = hostsMod
        .loadRegistry(__dirname)
        .hosts.filter((h) => h.hooksPath && h.defaultSeat)
        .map((h) => h.defaultSeat);
      if (seats.length === 0) return [];
      const busy = [];
      for (const seat of seats) {
        try { if (journalMod.seatBusy(ws, seat)) busy.push(seat); } catch {}
      }
      return busy;
    } catch { return []; }
  };
  // #142 (owner ruling, 2026-11-01): the updater honours the workspace
  // policy — runtime.pin stages nothing past the pin, updates.paused stops
  // every check before any fetch, and the retry cap / disk floor defaults
  // come from updates.maxStagingAttempts / updates.diskFloorGB when set.
  // #142 round 4 (review, HIGH): a getter, not a one-time read — the updater
  // re-reads the policy at the start of every check, so a pause takes effect
  // without a reload, and gets loadPolicy's full result (not policyFor's
  // undefined-on-error) so an invalid policy.json pauses updates instead of
  // silently dropping pause/pin/cap/floor.
  const updater = new Updater({
    home,
    ...(ws ? { policyGetter: () => mb.loadPolicy(ws) } : {}),
    log: (s) => out.appendLine(`[${new Date().toISOString()}] ${s}`),
    isIdle: () => doorbells.every((d) => d.isIdle()),
    workspaces: () => (ws ? [ws] : []),
    hookSeatsBusy,
    // v0.7.1 #88 (b): approval-blocked seats feed waitIdle's deadlock breaker.
    approvalBlockedSeats,
    // v0.7.0 Task 14: a release whose shim is unchanged swaps the doorbell in
    // place (the shim's _swapDoorbell, with the Task 13 handover) instead of
    // reinstalling the VSIX and reloading the window. The command is
    // registered by the shim; if it is missing (an old shim), the swap
    // reports failure and the updater keeps the old behaviour on retry.
    applyDoorbell: async (extDir) => {
      try {
        return (await vscode.commands.executeCommand("agentBridge._swapDoorbell", extDir)) ?? { ok: false, reason: "the shim returned no result" };
      } catch (e) {
        return { ok: false, reason: `the shim swap command is unavailable: ${e && e.message ? e.message : e}` };
      }
    },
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
      const kind = classifyUpdateBroadcast(text);
      if (kind === "update-failed") notifyOwner(kind, `Agent Bridge: ${text}`, "Update now", "agentBridge.checkForUpdates");
      else if (kind) notifyOwner(kind, `Agent Bridge: ${text}`, kind === "update-waiting" ? "Open panel" : "Show seat", "agentBridge.status");
    },
  });
  const checkForUpdates = async (manual) => {
    const r = await updater.check();
    out.appendLine(`[${new Date().toISOString()}] update check: ${JSON.stringify(r)}`);
    if (manual) {
      const msg = updateCheckMessage(r, home);
      if (msg) vscode.window.showInformationMessage(msg);
    }
    return r;
  };
  A.updater = updater;
  if (attachNote) updater.writeState({ result: "WARN", status: "not-attached", version: "unknown", reason: attachNote });
  updater.start({ firstDelayMs: 60 * 1000 });

  // v0.7.1 #86: an update check requested over the bridge (lead or human seat
  // only, audited on the mailbox side). The doorbell picks the request up on
  // its next tick and runs one forced check — the same updater, staged tests
  // and rollback, no new path. A check already running is not started twice
  // (the updater's own `busy` flag covers that); the requester is told the
  // result through the standard update broadcasts.
  if (ws) {
    const updateCheckFile = path.join(ws, ".agent-bridge", "update-check.json");
    let checking = false;
    const updateCheckTimer = setInterval(async () => {
      let req = null;
      try { req = JSON.parse(fs.readFileSync(updateCheckFile, "utf8")); } catch { return; /* no request */ }
      try { fs.unlinkSync(updateCheckFile); } catch {}
      if (!req || !req.by || checking) return;
      checking = true;
      try {
        out.appendLine(`[${new Date().toISOString()}] update check requested over the bridge by ${req.by}`);
        const r = await updater.check({ force: true });
        out.appendLine(`[${new Date().toISOString()}] requested update check: ${JSON.stringify(r)}`);
        try {
          const mb2 = mb;
          mb2.sendMessage(ws, doorbells[0]?.seat ?? "agent-bridge", req.by, `UPDATE CHECK (requested by you): ${JSON.stringify(r)}`, { subject: "update-check" });
        } catch (e) { out.appendLine(`update check reply failed: ${e.message}`); }
      } finally {
        checking = false;
      }
    }, 2000);
    if (updateCheckTimer.unref) updateCheckTimer.unref();
    A.timers.push(updateCheckTimer);
  }

  A.subs.push(
    registerCommandOnce(A, "agentBridge.checkForUpdates", () => checkForUpdates(true)),
    registerCommandOnce(A, "agentBridge.rollback", async () => {
      const r = await updater.rollback();
      out.appendLine(`[${new Date().toISOString()}] rollback: ${JSON.stringify(r)}`);
      if (r.status !== "rolled-back") vscode.window.showInformationMessage(`Agent Bridge rollback: ${r.status}`);
    }),
  );
}

// The bob-api doorbell: wiring of ./bob-wake.js to this editor. The agent's
// API, focus command, log location and delivery choice all come from the
// host's registry entry (`match.extensionIds`, `wake`).
async function startBobDoorbell(A, host, { ws, mb, policy, out }) {
  const vscode = require("vscode");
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
  const logsRoot = path.join(os.homedir(), ...String(wake.logsDir).split("/"));
  const folder = (vscode.workspace.workspaceFolders ?? []).find((f) => f.uri.fsPath === ws);
  const log = (t) => out.appendLine(`[${new Date().toISOString()}] ${t}`);
  mb.recordWake(ws, seat, { level: wake.delivery, status: "confirmed" });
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
        try { mb.sendMessage(ws, "bridge", policy?.lead || "*", `${seat}: ${text.replace(/^Agent Bridge: /, "")}`, { subject: "integration" }); } catch (e) { lostWrite("sendMessage", e); }
      }
    } catch (e) { log(`integration ${host.id} install failed: ${e && e.message ? e.message : e}`); }
  };
  ensureIntegration();
  const it = setInterval(ensureIntegration, wake.integrationCheckMs);
  A.timers.push(it);
  const bell = bobWake.makeBobDoorbell({
    api, ws, seat, mb, log, wake,
    // #201: per-seat doorbell setting — "off" means the seat reads its inbox
    // on its own schedule and is never rung.
    doorbell: policy?.doorbell?.[seat],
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
  A.timers.push(t);
}

/**
 * The model the agent is set to use, as "<provider>/<model>", read from its
 * settings. roo-family agents keep one model field per provider (apiModelId
 * for Anthropic, openAiModelId, openRouterModelId, …), so pick the one named
 * for the active provider and fall back to apiModelId.
 */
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

module.exports = {
  start,
  stop,
  // #120 (v0.7.12 Part B): the shared terminal close, re-exported from the
  // mailbox module the doorbell loads as `mb` (server/src/mailbox.ts) so a
  // test or another process can claim a request's envelope by atomic rename
  // through the exact same code path.
  closeRequest: (ws, seat, msgId, outcome, text) => {
    // The mailbox module is ESM and loaded lazily; re-export through the
    // promise-free sync path the doorbell already has (journalReady holds
    // the loader for journal.mjs; mailbox.mjs loads the same way in start).
    // For the test's direct require() of doorbell.js outside a start(),
    // resolve mailbox.mjs synchronously is impossible (ESM), so load it once
    // here on first call and cache.
    if (!doorbellMailboxMod) throw new Error("closeRequest called before start(); the mailbox module is loaded by start()");
    return doorbellMailboxMod.closeRequest(ws, seat, msgId, outcome, text);
  },
  // #55 test hooks — the notification layer is exercised without a real editor.
  _notifyOwner: notifyOwner,
  _ownerNotified: ownerNotified,
  _classifyUpdateBroadcast: classifyUpdateBroadcast,
  _updateCheckMessage: updateCheckMessage,
};
