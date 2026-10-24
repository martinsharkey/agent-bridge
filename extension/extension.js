// Agent Bridge — per-window doorbell between the workspace agent-bridge mailbox
// (<workspace>/.agent-bridge) and Zoo Code running in the same window.
//
// Grounding:
// - Activation on window start: "onStartupFinished" — VS Code docs, api/references/activation-events.
// - Extension<T>.exports / extensions.getExtension / workspace.workspaceFolders /
//   window.createOutputChannel / commands.registerCommand — @types/vscode.
// - Zoo API (activate() return value): startNewTask({configuration,text}) → taskId,
//   sendMessage(text), getCurrentTaskStack(), events message/taskActive/taskIdle/
//   taskInteractive/taskCompleted/taskAborted — observed in Zoo Code 3.91 (docs/zoo-api-observed.md).
// - Mailbox: ./mailbox.mjs, a copy of server/build/mailbox.js made by `npm run setup` (ESM, loaded with import();
//   .mjs so Node treats it as ESM whatever its version; this package itself is CommonJS).
//
// Behaviour: on start, announces "bridge up" to all agents; then for each
// message sent directly to "zoo" (oldest first, one at a time, only while Zoo is
// idle) starts a Zoo task with the message text, and writes Zoo's completion
// result back as a reply. A broadcast is never a task: it is marked read and
// logged, because a broadcast is information for every seat, not a request.
//
// Zoo is not told by its host which seat it holds or which model it is, so the
// doorbell tells it: the seat record carries the product (the extension's
// displayName), the application (vscode.env.appName) and the model read from
// Zoo's own settings (getConfiguration), and every task Zoo is given opens with
// that identity and the rule that it acts only as itself. A Zoo follow-up question is forwarded to the sender;
// the sender's reply to that question is passed back into Zoo.

const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Known Zoo/Roo-family extension IDs — extended as forks appear.
// The real guard is the API probe below; this list just avoids activating
// every extension in the host to find the right one.
const ZOO_IDS = [
  "zoocodeorganization.zoo-code",   // Zoo Code
  "rooveterinaryinc.roo-cline",     // Roo Code
  "ibm.bob-code",                   // IBM Bob built-in agent runner
  "saoudrizwan.claude-dev",         // Cline (fallback)
];
const AGENT = "zoo";

let timer;
let updateTimer;
let firstCheck;
let out;

async function activate(context) {
  out = vscode.window.createOutputChannel("Agent Bridge");

  // Find the first workspace folder that has .roo/mcp.json with agent-bridge configured.
  // This handles both single-root and multi-root workspaces.
  const folders = vscode.workspace.workspaceFolders ?? [];
  const ws = folders.map(f => f.uri.fsPath).find(p => {
    try {
      return fs.readFileSync(path.join(p, ".roo", "mcp.json"), "utf8").includes("agent-bridge");
    } catch { return false; }
  });
  if (!ws) {
    out.appendLine("agent-bridge not configured in any workspace folder (.roo/mcp.json); idle. Run `agent-bridge init` to enable.");
    return;
  }
  const mb = await import(pathToFileURL(path.join(__dirname, "mailbox.mjs")).href);

  // Zoo rewrites .roo/mcp.json from its in-memory copy (e.g. when a tool is toggled in its
  // MCP settings) and has been observed to drop bridge tools from alwaysAllow. Without them
  // every bridge call stops at an approval click. Restore them whenever they go missing.
  const BRIDGE_TOOLS = ["whoami", "discover", "send", "read_inbox", "wait_for_messages", "ask", "reply", "list_agents", "transcript"];
  const rooMcpPath = path.join(ws, ".roo", "mcp.json");
  function ensureAlwaysAllow() {
    try {
      const cfg = JSON.parse(fs.readFileSync(rooMcpPath, "utf8"));
      const entry = cfg?.mcpServers?.["agent-bridge"];
      if (!entry) return [];
      const allow = Array.isArray(entry.alwaysAllow) ? entry.alwaysAllow : [];
      const missing = BRIDGE_TOOLS.filter((t) => !allow.includes(t));
      if (missing.length === 0) return [];
      entry.alwaysAllow = [...allow, ...missing];
      fs.writeFileSync(rooMcpPath, JSON.stringify(cfg, null, 2) + "\n");
      return missing;
    } catch (e) {
      out.appendLine(`alwaysAllow check failed: ${e && e.message ? e.message : e}`);
      return [];
    }
  }

  // Probe: find the first extension that exports the Zoo task API,
  // regardless of publisher or extension ID (handles Zoo, Roo, Bob, forks).
  function hasZooApi(exports) {
    return exports &&
      typeof exports.startNewTask === "function" &&
      typeof exports.on === "function";
  }

  let zoo = null;
  let zooExtId = null;

  // 1. Try known IDs first (avoids activating everything).
  for (const id of ZOO_IDS) {
    const ext = vscode.extensions.getExtension(id);
    if (!ext) continue;
    try {
      const api = ext.isActive ? ext.exports : await ext.activate();
      if (hasZooApi(api)) { zoo = api; zooExtId = id; break; }
    } catch {}
  }

  // 2. Fallback: scan all installed extensions for any that export the API.
  if (!zoo) {
    for (const ext of vscode.extensions.all) {
      if (ZOO_IDS.includes(ext.id)) continue; // already tried
      try {
        // Only activate extensions that look like AI coding agents by their ID.
        if (!/cline|roo|zoo|bob|aider|cursor|copilot-chat/i.test(ext.id)) continue;
        const api = ext.isActive ? ext.exports : await ext.activate();
        if (hasZooApi(api)) { zoo = api; zooExtId = ext.id; break; }
      } catch {}
    }
  }

  if (!zoo) {
    out.appendLine(
      "No Zoo-compatible AI agent extension found. Tried: " + ZOO_IDS.join(", ") +
      " and scanned all agent-like extensions. Install Zoo Code, Roo Code, or IBM Bob Code."
    );
    return;
  }
  out.appendLine(`Using agent extension: ${zooExtId}`);

  // --- Who Zoo is, for the seat record and every task ---
  const zooExt = vscode.extensions.getExtension(zooExtId);
  const pkg = (zooExt && zooExt.packageJSON) || {};
  const product = pkg.displayName || zooExtId;
  const productId = pkg.version ? `${zooExtId} ${pkg.version}` : zooExtId;
  const ide = (vscode.env && vscode.env.appName) || undefined;
  // Read through the editor's own extension API, the strongest evidence of what Zoo is.
  let identity = {
    host: zooExtId,
    product,
    productId,
    productVia: "host-api",
    ...(ide ? { ide } : {}),
    ...(vscode.version ? { ideVersion: vscode.version } : {}),
    evidence: {
      osUser: require("node:os").userInfo().username,
      hostname: require("node:os").hostname(),
      ...(zooExt && zooExt.extensionPath ? { extensionPath: zooExt.extensionPath } : {}),
    },
  };
  let identityAt = 0;
  function refreshIdentity() {
    if (Date.now() - identityAt < 10000) return identity;
    identityAt = Date.now();
    const model = zooModel(zoo);
    identity = { ...identity, ...(model ? { llm: model, llmSource: "detected" } : {}) };
    return identity;
  }
  const seatInfo = () => mb.listAgents(ws).find((a) => a.name === AGENT) || { name: AGENT, ...identity };
  const youAre = () => `${mb.describeSeat(seatInfo())} ${mb.seatRule(AGENT)}`;

  // --- In-flight persistence (survives a window reload) ---
  // Whenever `current` gets a taskId, the request is written to
  // <workspace>/.agent-bridge/inflight-zoo.json so a restarted extension can
  // restore it and still reply when Zoo's task finishes. Deleted in finish()
  // and when starting the task fails.
  const inflightFile = path.join(ws, ".agent-bridge", "inflight-zoo.json");
  function saveInflight() {
    if (!current || !current.taskId) return;
    try {
      fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(inflightFile, JSON.stringify({
        msgId: current.msg.id,
        from: current.msg.from,
        taskId: current.taskId,
        startedAt: current.lastAt ?? Date.now(),
      }));
    } catch (e) {
      out.appendLine(`inflight save failed: ${e && e.message ? e.message : e}`);
    }
  }
  function clearInflight() {
    try { fs.unlinkSync(inflightFile); } catch {}
  }

  // --- Zoo state tracking ---
  // Zoo state: "idle" only once observed idle; at activation an open task means wait (never evict).
  let state = "unknown";
  const stackEmpty = () => {
    try { return (zoo.getCurrentTaskStack() ?? []).length === 0; } catch { return false; }
  };
  let current = null; // { msg, taskId, result, question }
  const lastText = new Map(); // taskId -> latest completion_result text
  zoo.on("taskActive", (taskId) => {
    state = "busy";
    if (current && taskId === current.taskId) { current.waitingSince = null; current.approvalNotified = false; }
  });
  for (const ev of ["taskIdle", "taskInteractive", "taskCompleted", "taskAborted", "taskResumable"]) {
    zoo.on(ev, () => (state = "idle"));
  }
  // A task that becomes interactive is waiting for the user: an approval click, a follow-up
  // question, or (when finished) result acceptance. Start the clock; tick() decides.
  zoo.on("taskInteractive", (taskId) => {
    if (current && taskId === current.taskId && !current.waitingSince) current.waitingSince = Date.now();
  });
  zoo.on("message", ({ taskId, message }) => {
    if (!current || taskId !== current.taskId || !message || message.partial) return;
    current.lastAt = Date.now();
    current.pendingApproval =
      message.type === "ask" && ["tool", "command", "use_mcp_server", "browser_action_launch"].includes(message.ask)
        ? { kind: message.ask, detail: (message.text ?? "").slice(0, 600) }
        : null;
    if (message.type === "say" && message.say === "completion_result") lastText.set(taskId, message.text ?? "");
    if (message.type === "ask" && message.ask === "completion_result") finish(lastText.get(taskId) ?? "(no result text)");
    if (message.type === "ask" && message.ask === "followup" && !current.question) {
      const q = mb.sendMessage(ws, AGENT, current.msg.from, `zoo (${product}) has a question about your request ${current.msg.id}:\n\n${message.text ?? ""}\n\nReply to THIS message to answer.`, {
        subject: "zoo-question",
      });
      current.question = q.id;
      log(`forwarded question ${q.id} to ${current.msg.from}`);
    }
  });
  zoo.on("taskAborted", (taskId) => {
    if (current && taskId === current.taskId) finish("ABORTED: the Zoo task was cancelled before completing.");
  });

  function finish(text) {
    const done = current;
    current = null;
    clearInflight();
    // Zoo may already have answered with the bridge's own `reply` tool; don't answer twice.
    try {
      const already = mb.transcript(ws, 500).some((m) => m.from === AGENT && m.replyTo === done.msg.id);
      if (already) { log(`Zoo already replied to ${done.msg.id}; not sending a second reply`); return; }
    } catch {}
    try {
      mb.replyTo(ws, AGENT, done.msg.id, text);
      log(`replied to ${done.msg.from} for ${done.msg.id}`);
    } catch (e) {
      log(`reply failed: ${e.message}`);
    }
  }

  function log(s) {
    out.appendLine(`[${new Date().toISOString()}] ${s}`);
  }

  async function tick() {
    try {
      mb.heartbeat(ws, AGENT, refreshIdentity());
      if (current) {
        // Zoo waiting on a human for >20 s (and not a forwarded question)? Tell the requester once.
        const since = current.waitingSince ?? (current.pendingApproval ? current.lastAt : null);
        if (since && !current.question && !current.approvalNotified && Date.now() - since > 20000) {
          current.approvalNotified = true;
          const what = current.pendingApproval
            ? `a human approval click (${current.pendingApproval.kind})${current.pendingApproval.detail ? `:\n\n${current.pendingApproval.detail}` : ""}`
            : "a human action in the Zoo panel (approval or input)";
          mb.sendMessage(ws, AGENT, current.msg.from, `Zoo is waiting for ${what}\n\n(on your request ${current.msg.id})`, { subject: "zoo-approval" });
          log(`approval wait notified to ${current.msg.from}`);
        }
        // Answer to a forwarded question?
        if (current.question) {
          const ans = mb.readInbox(ws, AGENT, { ack: true, filter: (m) => m.replyTo === current.question });
          if (ans.length) {
            current.question = null;
            await zoo.sendMessage(ans[0].body);
            log(`passed answer from ${ans[0].from} into Zoo`);
          }
        }
        return;
      }
      if (!(stackEmpty() || state === "idle")) return; // never evict work in progress
      // A broadcast is information for every seat, never a task for Zoo.
      const broadcasts = mb.readInbox(ws, AGENT, { ack: true, filter: (m) => m.to !== AGENT });
      for (const b of broadcasts) log(`broadcast from ${b.from} noted, not a task: ${b.body.slice(0, 120)}`);
      const next = mb.readInbox(ws, AGENT, { filter: (m) => m.to === AGENT && !m.replyTo && !m.refusal })[0];
      if (!next) return;
      mb.readInbox(ws, AGENT, { ack: true, filter: (m) => m.id === next.id });
      // F7a: the worker instructions come from the workspace policy when there
      // is one (.agent-bridge/policy.json), and are exactly today's fixed text
      // when there is not. An invalid policy falls back to the same text and
      // is reported by `agent-bridge doctor`.
      const policyResult = mb.loadPolicy(ws);
      const policy = policyResult.error ? undefined : policyResult.policy;
      if (policyResult.error) log(`policy.json invalid, using default instructions: ${policyResult.error}`);
      const instructions = mb.workerInstructions(policy, AGENT);
      const where = policy && policy.workspace ? `${ws} (workspace "${policy.workspace}")` : ws;
      const text =
        `${youAre()}\n\n` +
        `This request was sent to you, ${AGENT}, by the seat ${next.from}${next.fromHandle ? ` (handle ${next.fromHandle})` : ""} via agent-bridge (message id ${next.id}). ` +
        `${next.from} is another agent, not you. ` +
        `Work in ${where}. ${instructions} ` +
        `Finish with attempt_completion containing the full result — it is delivered back automatically, ` +
        `so do NOT call the agent-bridge reply tool for this request.\n\n${next.body}`;
      const repaired = ensureAlwaysAllow();
      if (repaired.length) log(`restored alwaysAllow for agent-bridge tools: ${repaired.join(", ")}`);
      current = { msg: next, taskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false, waitingSince: null };
      state = "busy";
      current.taskId = await zoo.startNewTask({ configuration: {}, text });
      saveInflight();
      log(`started Zoo task ${current.taskId} for ${next.from} message ${next.id}`);
    } catch (e) {
      log(`tick error: ${e && e.message ? e.message : e}`);
      if (current && !current.taskId) {
        clearInflight();
        try { mb.replyTo(ws, AGENT, current.msg.id, `ERROR: could not start a Zoo task: ${e.message}`); } catch {}
        current = null;
      }
    }
  }

  // --- Restore an in-flight request left behind by a window reload ---
  // The extension host died mid-task; Zoo (same window) kept running. If the
  // task is still open, the normal event listeners reply when it completes. If
  // Zoo already finished it while the bridge was down, no further events will
  // arrive: detect it from Zoo's task history and reply now.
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
    current = {
      msg,
      taskId: saved.taskId,
      question: null,
      lastAt: Date.now(),
      pendingApproval: null,
      approvalNotified: true, // never nag about approvals for a task that predates this life
      waitingSince: null,
    };
    state = "busy";
    log(`restored in-flight request ${msg.id} (Zoo task ${saved.taskId}) after reload`);

    // The task still being open (in Zoo's current stack) is the common case
    // after a reload: Zoo re-registers the surviving task. Read the stack
    // before any await, so it reflects the moment of activation.
    try {
      if ((zoo.getCurrentTaskStack() ?? []).includes(saved.taskId)) return;
    } catch {}

    // Did Zoo finish the task while the bridge was down? Then no events fire.
    const inHistory = async () => {
      try {
        if (typeof zoo.isTaskInHistory === "function") return await zoo.isTaskInHistory(saved.taskId);
      } catch {}
      try {
        if (typeof zoo.getTaskHistoryItem === "function") return (await zoo.getTaskHistoryItem(saved.taskId)) !== undefined;
      } catch {}
      return undefined; // cannot tell from the API
    };
    const known = await inHistory();
    // The API cannot tell whether Zoo knows the task: keep listening — the
    // event listeners reply when events arrive.
    if (known === undefined) return;
    // Zoo does not know the task at all (it cannot be loaded): nothing will
    // ever arrive for it either; answer rather than block the bridge forever.
    // Otherwise Zoo knows the task and it is not open now: it finished while we
    // were down.
    // Try to read the result text from the task history record.
    let result = null;
    try {
      if (typeof zoo.getTaskHistoryItem === "function") {
        const item = await zoo.getTaskHistoryItem(saved.taskId);
        const text = item && typeof item === "object"
          ? (item.lastResult ?? item.result ?? item.completionResult ?? (typeof item.task === "string" ? null : undefined))
          : undefined;
        if (typeof text === "string" && text.trim()) result = text;
      }
    } catch {}
    finish(result ?? `Zoo finished task ${saved.taskId} while the bridge was restarting; result is in the Zoo panel.`);
  }

  // --- Self-updater: follow release tags on the bridge's git remote ---
  const { Updater, defaultHome } = require("./updater.js");
  const home = process.env.AGENT_BRIDGE_HOME || defaultHome();
  const updater = new Updater({
    home,
    log,
    isIdle: () => !current,
    workspaces: () => [ws],
    installVsix: async (vsix) => {
      await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(vsix));
    },
    promptReload: async (version) => {
      const pick = await vscode.window.showInformationMessage(
        `Agent Bridge updated to ${version}. Reload the window to run the new extension (CLI, hooks and server are already updated).`,
        "Reload Window", "Later");
      if (pick === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
    },
    announce: (version, from) => {
      try {
        mb.sendMessage(ws, AGENT, "*", `BRIDGE UPDATED: ${from} -> ${version}. Reconnect the agent-bridge MCP server to load the new server build.`, { subject: "bridge-updated" });
      } catch (e) { log(`update announce failed: ${e.message}`); }
    },
  });
  const checkForUpdates = async (manual) => {
    const r = await updater.check();
    log(`update check: ${JSON.stringify(r)}`);
    if (manual) {
      const msg = { "up-to-date": `Agent Bridge is up to date (${r.current}).`, "no-releases": "No release tags found on the remote.",
        "staging-failed": `Update ${r.latest} failed its tests; staying on ${r.current}.`, "another-window-updating": "Another window is already updating.",
        "not-a-git-install": `${home} is not a git clone; cannot self-update.`, "error": `Update check failed: ${r.error}` }[r.status];
      if (msg) vscode.window.showInformationMessage(msg);
    }
  };
  firstCheck = setTimeout(() => checkForUpdates(false), 60 * 1000);
  updateTimer = setInterval(() => checkForUpdates(false), 6 * 60 * 60 * 1000);

  context.subscriptions.push(
    vscode.commands.registerCommand("agentBridge.checkForUpdates", () => checkForUpdates(true)),
    vscode.commands.registerCommand("agentBridge.rollback", async () => {
      const r = await updater.rollback();
      log(`rollback: ${JSON.stringify(r)}`);
      if (r.status !== "rolled-back") vscode.window.showInformationMessage(`Agent Bridge rollback: ${r.status}`);
    }),
    { dispose: () => { clearInterval(updateTimer); clearTimeout(firstCheck); } },
    vscode.commands.registerCommand("agentBridge.status", () => {
      const agents = mb.listAgents(ws).map((a) => `${a.name} (last seen ${a.lastSeen})`).join(", ");
      vscode.window.showInformationMessage(`Agent bridge: ${current ? `working on ${current.msg.id}` : stackEmpty() || state === "idle" ? "Zoo idle — ready" : "waiting: Zoo has an open task (finish it or start a New Task)"} · agents: ${agents}`);
    }),
    { dispose: () => clearInterval(timer) }
  );

  const repairedAtStart = ensureAlwaysAllow();
  if (repairedAtStart.length) out.appendLine(`restored alwaysAllow for agent-bridge tools: ${repairedAtStart.join(", ")}`);

  // Restore any request orphaned by a reload before the tick loop starts.
  restoreInflight().catch((e) => log(`inflight restore failed: ${e && e.message ? e.message : e}`));

  // Announce: the bridge (and Zoo) are back.
  mb.heartbeat(ws, AGENT, refreshIdentity());
  try {
    mb.sendMessage(ws, AGENT, "*", "BRIDGE UP: Zoo is reachable via agent-bridge in this workspace. Use ask/send to 'zoo'.", { subject: "bridge-up" });
  } catch (e) {
    log(`announce failed: ${e.message}`);
  }
  log(`active for ${ws}`);
  timer = setInterval(tick, 1000);
}

/**
 * The model Zoo is set to use, as "<provider>/<model>", read from its settings.
 * Zoo keeps one model field per provider (apiModelId for Anthropic,
 * openAiModelId, openRouterModelId, …), so pick the one named for the active
 * provider and fall back to apiModelId.
 */
function zooModel(zoo) {
  try {
    if (typeof zoo.getConfiguration !== "function") return undefined;
    const cfg = zoo.getConfiguration() || {};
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
  clearInterval(updateTimer);
  clearTimeout(firstCheck);
}

module.exports = { activate, deactivate };
