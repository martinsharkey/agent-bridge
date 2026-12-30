// Agent Bridge — the SHIM (v0.7.0 Task 13, #31): the VSIX ships only this
// file plus the doorbell module it loads. On activation it detects the
// workspace (the #57 ranking), then loads the hot-swappable doorbell
// (./doorbell.js from the installed release folder — <ws>/.agent-bridge/
// runtime/<version>/extension/doorbell.js in a workspace runtime, else the
// copy beside the shim) and calls start(ctx) / stop().
//
// An update swaps doorbell.js with NO window reload; a reload happens only
// when the shim itself changes (Task 14). The shim therefore exposes
// _swapDoorbell() (also used by the tests): stop() the live doorbell, load
// the module fresh from the same release folder, start(handover). A failed
// start rolls back to the previous release's doorbell (Task 14).
//
// Grounding:
// - Activation on window start: "onStartupFinished" — VS Code docs, api/references/activation-events.
// - workspace.workspaceFolders / window.createOutputChannel / commands.registerCommand — @types/vscode.
// - roo-family API (activate() return value): startNewTask({configuration,text}) → taskId,
//   sendMessage(text), getCurrentTaskStack(), events message/taskActive/taskIdle/
//   taskInteractive/taskCompleted/taskAborted — observed in Zoo 3.91 (docs/zoo-api-observed.md).
// - Mailbox: ./mailbox.mjs, a copy of server/build/mailbox.js made by `npm run setup` (ESM, loaded with import();
//   .mjs so Node treats it as ESM whatever its version; this package itself is CommonJS).
// - Host adapters: ./hosts.mjs (copy of server/build/hosts.js) + ./registry.json — part R.
//   Which extensions to drive, their seats and their config files all come from
//   hosts/registry.json merged with the workspace policy's `hosts` entries; a new
//   compatible agent needs only a registry or policy entry, not a change here.
//
// Behaviour: on start, the doorbell announces "bridge up" to all agents for
// every matched host; then for each message sent directly to a host's seat
// (oldest first, one at a time per host, only while that host's agent is
// idle) starts a task with the message text, and writes the completion
// result back as a reply. A broadcast is never a task: it is marked read and
// logged, because a broadcast is information for every seat, not a request.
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

let out;
/** The doorbell module this shim last started (its stop()/start() are ours to call). */
let doorbell = null;
let approvalWatch = null; // { stop() } of the watcher this window started
/** The release folder doorbell.js was last loaded from. */
let releaseDir = null;
/** The activation context of the live doorbell (ws + extension context). */
let activeCtx = null;
/** #55: the doorbell's own test hooks re-exported (notifyOwner et al.). */
let hooks = {};
/** #84: the idle watch — file watchers + the workspace-folders subscription
 * kept alive while the shim is idle, so `init` in another terminal attaches
 * the doorbell with no window reload. Disposed as soon as the doorbell
 * attaches to a workspace (or on deactivate). */
let idleWatch = null;
/** #84: the last workspace detection result, so the re-check can tell a real
 * change (idle -> attached) from a no-op (still idle). */
let idleNote = null;

/** v0.7.0 Task 13: resolve the release folders the doorbell can be loaded
 * from, NEWEST FIRST. The workspace runtime (v0.6.8 #53) holds one folder per
 * version under <ws>/.agent-bridge/runtime/; the newest one whose
 * extension/doorbell.js exists wins. A workspace with no runtime (a dev tree,
 * a pre-0.6.8 install not yet migrated) loads the copy beside the shim — this
 * file's own folder, which IS the installed release for a VSIX-only install.
 *
 * v0.7.0 Part 0 (lead review of 990b272): a LIST, not one folder. A failed
 * doorbell swap used to leave the bad release installed as the runtime's
 * newest folder, and the next window reload then died in activate() with no
 * fallback. activate() now walks this list: the newest release first, then
 * each older one, then the shim's own folder. */
function resolveReleaseDirs(ws) {
  const dirs = [];
  if (ws) {
    const runtime = path.join(ws, ".agent-bridge", "runtime");
    try {
      const versions = fs
        .readdirSync(runtime)
        .filter((d) => /^\d+\.\d+\.\d+$/.test(d) && fs.existsSync(path.join(runtime, d, "extension", "doorbell.js")))
        .sort(cmpVersions);
      for (const v of versions) dirs.push(path.join(runtime, v, "extension"));
    } catch { /* no runtime yet */ }
  }
  // Newest first (the sort is ascending), and the shim's own folder as the
  // last resort so activation survives even a fully broken runtime.
  dirs.reverse();
  if (dirs[dirs.length - 1] !== __dirname) dirs.push(__dirname);
  return dirs;
}
/** Back-compat single-folder view of resolveReleaseDirs (the newest one). */
function resolveReleaseDir(ws) {
  return resolveReleaseDirs(ws)[0];
}

/** Newest-last semver comparison for folder names (x.y.z). */
function cmpVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/**
 * #84: watch for the workspace becoming configured while the shim is idle.
 *
 * Grounding — VS Code's own file watching, per the vendored API docs
 * (corpora/vendor/vscode/vscode-api.d.ts.md:14034-14089): "The basic anatomy
 * of a file watcher is as follows: const watcher =
 * vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(<folder>,
 * <pattern>)); watcher.onDidChange(uri => ...); watcher.onDidCreate(uri =>
 * ...); watcher.onDidDelete(uri => ...); watcher.dispose();" — and
 * workspace.onDidChangeWorkspaceFolders for folders added/removed after
 * activation. A RelativePattern per open folder also covers "out of workspace"
 * watching (same doc: "pass in a `Uri` to such a folder").
 *
 * What is watched, per open folder: `.agent-bridge/init.json` (the #57 marker
 * `init` writes) and every registered host's config path (a folder a
 * pre-marker workspace configured). On any event, the #57 ranking is re-run;
 * when a workspace is now chosen, the idle doorbell is stopped (handover
 * intact) and the real one started — no window reload. A stray folder never
 * initialises, so no event under it can ever produce a chosen workspace.
 */
function startIdleWatch(context, { mb, hostsMod, warnOwner }) {
  if (idleWatch) return; // already watching
  const disposables = [];
  const folders = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const policyHosts = (ws) => {
    try {
      const pr = mb.loadPolicy(ws);
      return pr.error ? undefined : pr.policy;
    } catch { return undefined; }
  };
  const registryFor = (ws) => hostsMod.mergeHosts(hostsMod.loadRegistry(__dirname), policyHosts(ws)?.hosts);
  const ownHostIds = hostsMod.loadRegistry(__dirname).hosts.filter((h) => h.api === "roo-family").map((h) => h.id);
  const watched = new Map(); // folder -> disposables (folders can be removed)
  const watchFolder = (folder) => {
    if (watched.has(folder)) return;
    const ds = [];
    // The init marker: `.agent-bridge/init.json` under this folder.
    ds.push(vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, ".agent-bridge/init.json")));
    // Every registered host's config path (relative paths only; a registry
    // entry with an absolute or home config is not per-workspace state).
    const relConfigs = [...new Set(hostsMod.loadRegistry(__dirname).hosts.map((h) => h.mcpConfig?.path).filter((p) => p && !p.startsWith("/") && !p.startsWith("~")))];
    for (const rel of relConfigs) ds.push(vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, rel)));
    for (const w of ds) {
      for (const ev of [w.onDidCreate, w.onDidChange, w.onDidDelete]) {
        try { ev(() => recheck()); } catch { /* watcher shape varies by host */ }
      }
    }
    watched.set(folder, ds);
    disposables.push(...ds);
  };
  for (const f of folders()) watchFolder(f);
  // Folders added to (or removed from) the window after activation.
  let sub;
  try {
    sub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const now = folders();
      for (const f of now) watchFolder(f);
      for (const [f, ds] of watched) {
        if (!now.includes(f)) {
          for (const d of ds) { try { d.dispose(); } catch { /* already gone */ } }
          watched.delete(f);
        }
      }
      recheck();
    });
    disposables.push(sub);
  } catch { /* host without the event: watchers above still cover the folders open now */ }
  idleWatch = { disposables, watched, recheck };
  try { context?.subscriptions?.push({ dispose: () => stopIdleWatch() }); } catch { /* no subscriptions list */ }

  async function recheck() {
    if (!idleWatch || !doorbell) return;
    const choice = mb.chooseWorkspace(folders(), registryFor, ownHostIds);
    const ws = choice.chosen;
    if (!ws) return; // still idle: nothing ranks a workspace yet
    if (choice.ambiguous.length) {
      const text = `Agent Bridge: ambiguous workspace: ${choice.ambiguous.join(" and ")} are each configured for agent-bridge, so this window attaches to none of them. Remove the agent-bridge entry from all but one, or open them in separate windows.`;
      if (text !== idleNote) {
        idleNote = text;
        warnOwner(text);
      }
      return;
    }
    // A workspace is now configured: stop the idle doorbell (handover intact)
    // and start the real one, the way activate() does. No window reload.
    idleNote = null;
    stopIdleWatch();
    out.appendLine(`workspace configured while idle: attaching to ${ws} (rank ${choice.rank}); no reload needed`);
    try { vscode.window.showInformationMessage("Agent Bridge: this workspace is now configured; attaching (no reload needed)."); } catch { /* message UI varies by host */ }
    const handover = await doorbell.stop();
    disposeIdlePalette(); // #130: the attached doorbell owns the palette ids
    activeCtx = { ws, context };
    const candidates = resolveReleaseDirs(ws);
    let started = false;
    let lastErr = null;
    for (let i = 0; i < candidates.length && !started; i++) {
      const dir = candidates[i];
      let mod;
      try {
        mod = await loadDoorbell(dir);
        await mod.start({ vscode, ws, context, out, handover });
        started = true;
        releaseDir = dir;
        doorbell = mod;
        out.appendLine(`doorbell loaded from ${path.join(dir, "doorbell.js")}`);
      } catch (e) {
        lastErr = e;
        try { await mod.stop(); } catch { /* nothing further to clean */ }
        const next = candidates[i + 1] ? `; falling back to ${path.join(candidates[i + 1], "doorbell.js")}` : "";
        out.appendLine(`doorbell rollback: the doorbell at ${path.join(dir, "doorbell.js")} failed (${e && e.message ? e.message : e})${next}`);
      }
    }
    if (!started) {
      out.appendLine(`attaching after idle failed: ${lastErr && lastErr.message ? lastErr.message : lastErr}; staying idle and watching`);
      registerIdlePalette(context);
      releaseDir = __dirname;
      doorbell = await loadDoorbell(releaseDir);
      await doorbell.start({ vscode, ws: null, context, out, handover });
      startIdleWatch(context, { mb, hostsMod, warnOwner });
    }
  }
}

/** #130: the shim's own palette commands, registered only while idle. */
let idlePalette = [];

/**
 * #86 (owner, 2026-10-31: "I have no console or ui way of checking agent
 * bridge updates or configuration"): "Agent Bridge: Check for updates" and
 * "Show status" must work in an idle window too, not fail with "command not
 * found". #130: they are registered only on the idle paths (ambiguous or
 * unconfigured), because an attached doorbell registers the same ids and
 * VS Code's registerCommand throws on a duplicate id; registering them first
 * made every attached doorbell's start() throw.
 */
function registerIdlePalette(context) {
  if (idlePalette.length) return;
  const reg = (id, fn) => {
    try {
      const d = vscode.commands.registerCommand(id, fn);
      idlePalette.push(d);
      context?.subscriptions?.push(d);
    } catch { /* the idle doorbell already holds this id */ }
  };
  reg("agentBridge.checkForUpdates", async () => {
    try {
      const upd = require(path.join(__dirname, "updater.js"));
      const r = await new upd.Updater({ home: __dirname, log: (m) => out.appendLine(m) }).check();
      vscode.window.showInformationMessage(`Agent Bridge: update check — ${r.status}${r.latest ? ` (latest ${r.latest})` : ""}`);
    } catch (e) {
      vscode.window.showWarningMessage(`Agent Bridge: update check failed (${e && e.message ? e.message : e})`);
    }
  });
  reg("agentBridge.status", async () => {
    vscode.window.showInformationMessage("Agent Bridge: no workspace configured; idle. Run `agent-bridge init` to enable.");
  });
}

/** #130: hand the palette ids back before an attached doorbell starts. */
function disposeIdlePalette() {
  for (const d of idlePalette) { try { d.dispose(); } catch { /* already gone */ } }
  idlePalette = [];
}

/** #84: tear the idle watch down (the doorbell attached, or the window dies). */
function stopIdleWatch() {
  if (!idleWatch) return;
  const { disposables } = idleWatch;
  idleWatch = null;
  for (const d of disposables) { try { d.dispose(); } catch { /* already gone */ } }
}

/** Load (or reload, bypassing the require cache) doorbell.js from `dir`. */
async function loadDoorbell(dir) {
  const file = path.join(dir, "doorbell.js");
  delete require.cache[require.resolve(file)];
  const mod = require(file);
  hooks = {
    _notifyOwner: mod._notifyOwner,
    _ownerNotified: mod._ownerNotified,
    _classifyUpdateBroadcast: mod._classifyUpdateBroadcast,
  };
  return mod;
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
    registerIdlePalette(context);
    const text = `Agent Bridge: ambiguous workspace: ${choice.ambiguous.join(" and ")} are each configured for agent-bridge, so this window attaches to none of them. Remove the agent-bridge entry from all but one, or open them in separate windows.`;
    warnOwner(text);
    for (const tied of choice.ambiguous) {
      try { mb.sendMessage(tied, "bridge", "*", text, { subject: "workspace-ambiguous" }); } catch (e) { out.appendLine(`NOT DELIVERED (sendMessage): ${e?.message ?? e}`); }
    }
    releaseDir = __dirname;
    doorbell = await loadDoorbell(releaseDir);
    out.appendLine(`doorbell loaded from ${path.join(releaseDir, "doorbell.js")}`);
    await doorbell.start({ vscode, ws: null, context, out, attachNote: text });
    return;
  }
  const ws = choice.chosen;
  if (!ws) {
    const text = "agent-bridge not configured in any workspace folder (no init marker and no registered host config); idle. Run `agent-bridge init` to enable.";
    out.appendLine(text);
    registerIdlePalette(context);
    releaseDir = __dirname;
    doorbell = await loadDoorbell(releaseDir);
    out.appendLine(`doorbell loaded from ${path.join(releaseDir, "doorbell.js")}`);
    await doorbell.start({ vscode, ws: null, context, out, attachNote: text });
    // #84: idle is not a decision made once. Watch every open folder for the
    // init marker and the registry's host config paths, plus workspace-folder
    // changes, and re-run detection when any of them changes — so `init` in
    // another terminal attaches the doorbell with no window reload.
    startIdleWatch(context, { mb, hostsMod, warnOwner });
    return;
  }
  stopIdleWatch();
  if (folderPaths.length > 1) out.appendLine(`workspace: ${ws} (rank ${choice.rank} of ${folderPaths.length} open folders)`);

  // --- Task 13: load the hot-swappable doorbell from the release folder ----
  // v0.7.0 Part 0: fall back to the next newest release, then to the shim's
  // own folder, when a start throws, and report it the way the swap path
  // does ("doorbell rollback: ..."). A partially-started doorbell is stopped
  // first, so none of its listeners are left behind.
  activeCtx = { ws, context };
  const candidates = resolveReleaseDirs(ws);
  let started = false;
  let lastErr = null;
  for (let i = 0; i < candidates.length && !started; i++) {
    const dir = candidates[i];
    let mod;
    try {
      mod = await loadDoorbell(dir);
      await mod.start({ vscode, ws, context, out });
      started = true;
      releaseDir = dir;
      doorbell = mod;
      out.appendLine(`doorbell loaded from ${path.join(dir, "doorbell.js")}`);
    } catch (e) {
      lastErr = e;
      // Stop the partially-started doorbell: a module whose start() threw
      // part-way through may have added listeners on host APIs already.
      try { await mod.stop(); } catch { /* nothing further to clean */ }
      const next = candidates[i + 1] ? `; falling back to ${path.join(candidates[i + 1], "doorbell.js")}` : "";
      out.appendLine(`doorbell rollback: the doorbell at ${path.join(dir, "doorbell.js")} failed (${e && e.message ? e.message : e})${next}`);
      try {
        vscode.window.showWarningMessage(`Agent Bridge: the doorbell at ${dir} failed (${e && e.message ? e.message : e})${next}`);
      } catch {}
    }
  }
  if (!started) throw lastErr;

  // The approval watcher: on by default, so a worker's safe prompts do not wait for a person.
  try {
    const { loadDaemonConfig } = await import(pathToFileURL(path.join(releaseDir, "approval-daemon.js")).href);
    const { startApprovalWatch } = require(path.join(__dirname, "approval-autostart.js"));
    approvalWatch = startApprovalWatch({ ws, releaseDir, config: loadDaemonConfig(ws), log: (t) => out.appendLine(t) });
  } catch (e) { out.appendLine(`approval watcher not started: ${e && e.message ? e.message : e}`); }

  // The window dies with a reload: nothing else to do here. Task 14 wires the
  // updater's swap to the registered command; the reload then applies only to
  // a shim change.
  try {
    context.subscriptions.push(vscode.commands.registerCommand("agentBridge._swapDoorbell", (dir) => _swapDoorbell(dir)));
  } catch { /* command id unchanged */ }
  context.subscriptions.push({ dispose: () => { deactivate(); } });
}

/**
 * v0.7.0 Task 13: swap the doorbell without a window reload. stop() hands the
 * in-flight seats over; the module is loaded fresh from `releaseDir` (the
 * updater repoints this at the NEW release before calling); start(handover)
 * re-attaches. A start failure rolls back to the previous release's doorbell
 * (Task 14's rollback: the old module is restarted with the same handover).
 * Test entry point too: the shim suite calls it directly.
 */
async function _swapDoorbell(newReleaseDir) {
  if (!doorbell) return { ok: false, reason: "not active" };
  const handover = await doorbell.stop();
  const prevDir = releaseDir;
  const dir = newReleaseDir || releaseDir;
  const startCtx = () => ({ vscode, ...(activeCtx ?? { ws: null, context: undefined }), out, handover });
  const restart = async (d) => {
    const mod = await loadDoorbell(d);
    try {
      await mod.start(startCtx());
    } catch (e) {
      // v0.7.0 Part 0: the new doorbell threw part-way through start() —
      // stop THIS module instance (the one that may have added listeners and
      // timers already) so none of them are left behind, then rethrow.
      try { await mod.stop(); } catch { /* nothing further to clean */ }
      throw e;
    }
    return mod;
  };
  let mod;
  try {
    mod = await restart(dir);
  } catch (e) {
    // Roll back: reload the previous release's doorbell (Task 14 failure path).
    try {
      doorbell = await restart(prevDir);
      releaseDir = prevDir;
      out.appendLine(`doorbell rollback: the new doorbell at ${dir} failed (${e && e.message ? e.message : e}); previous release restarted`);
    } catch (e2) {
      out.appendLine(`doorbell rollback failed: ${e2 && e2.message ? e2.message : e2}`);
    }
    return { ok: false, reason: `${e && e.message ? e.message : e}` };
  }
  doorbell = mod;
  releaseDir = dir;
  out.appendLine(`doorbell swapped to ${path.join(dir, "doorbell.js")}`);
  return { ok: true };
}

function deactivate() {
  stopIdleWatch();
  try { approvalWatch?.stop(); } catch {}
  approvalWatch = null;
  try { doorbell?.stop(); } catch {}
  doorbell = null;
}

// #55: test hooks — the notification layer lives in the doorbell now; the
// shim re-exports whatever the loaded doorbell exposes.
module.exports = {
  activate,
  deactivate,
  _swapDoorbell,
  get _doorbell() { return doorbell; },
  _notifyOwner: (...a) => hooks._notifyOwner?.(...a),
  get _ownerNotified() { return hooks._ownerNotified; },
  _classifyUpdateBroadcast: (...a) => hooks._classifyUpdateBroadcast?.(...a),
};
