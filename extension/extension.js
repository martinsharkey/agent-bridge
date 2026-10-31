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
/** The release folder doorbell.js was last loaded from. */
let releaseDir = null;
/** The activation context of the live doorbell (ws + extension context). */
let activeCtx = null;
/** #55: the doorbell's own test hooks re-exported (notifyOwner et al.). */
let hooks = {};

/** v0.7.0 Task 13: resolve the release folder the doorbell is loaded from.
 * The workspace runtime (v0.6.8 #53) holds one folder per version under
 * <ws>/.agent-bridge/runtime/; the newest one whose extension/doorbell.js
 * exists wins. A workspace with no runtime (a dev tree, a pre-0.6.8 install
 * not yet migrated) loads the copy beside the shim — this file's own folder,
 * which IS the installed release for a VSIX-only install. */
function resolveReleaseDir(ws) {
  if (!ws) return __dirname;
  const runtime = path.join(ws, ".agent-bridge", "runtime");
  try {
    const versions = fs
      .readdirSync(runtime)
      .filter((d) => /^\d+\.\d+\.\d+$/.test(d) && fs.existsSync(path.join(runtime, d, "extension", "doorbell.js")))
      .sort(cmpVersions);
    if (versions.length > 0) return path.join(runtime, versions[versions.length - 1], "extension");
  } catch { /* no runtime yet */ }
  return __dirname;
}

/** Newest-last semver comparison for folder names (x.y.z). */
function cmpVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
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
    const text = `Agent Bridge: ambiguous workspace: ${choice.ambiguous.join(" and ")} are each configured for agent-bridge, so this window attaches to none of them. Remove the agent-bridge entry from all but one, or open them in separate windows.`;
    warnOwner(text);
    for (const tied of choice.ambiguous) {
      try { mb.sendMessage(tied, "bridge", "*", text, { subject: "workspace-ambiguous" }); } catch {}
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
    releaseDir = __dirname;
    doorbell = await loadDoorbell(releaseDir);
    out.appendLine(`doorbell loaded from ${path.join(releaseDir, "doorbell.js")}`);
    await doorbell.start({ vscode, ws: null, context, out, attachNote: text });
    return;
  }
  if (folderPaths.length > 1) out.appendLine(`workspace: ${ws} (rank ${choice.rank} of ${folderPaths.length} open folders)`);

  // --- Task 13: load the hot-swappable doorbell from the release folder ----
  releaseDir = resolveReleaseDir(ws);
  doorbell = await loadDoorbell(releaseDir);
  out.appendLine(`doorbell loaded from ${path.join(releaseDir, "doorbell.js")}`);
  activeCtx = { ws, context };
  await doorbell.start({ vscode, ws, context, out });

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
    await mod.start(startCtx());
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
