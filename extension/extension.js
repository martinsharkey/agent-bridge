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
// - Mailbox: ./mailbox.js, a copy of server/build/mailbox.js made by `npm run setup` (ESM, loaded with import()).
//
// Behaviour: on start, announces "bridge up" to all agents; then for each
// message addressed to "zoo" (oldest first, one at a time, only while Zoo is
// idle) starts a Zoo task with the message text, and writes Zoo's completion
// result back as a reply. A Zoo follow-up question is forwarded to the sender;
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
  const mb = await import(pathToFileURL(path.join(__dirname, "mailbox.js")).href);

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

  // --- Zoo state tracking ---
  // Zoo state: "idle" only once observed idle; at activation an open task means wait (never evict).
  let state = "unknown";
  const stackEmpty = () => {
    try { return (zoo.getCurrentTaskStack() ?? []).length === 0; } catch { return false; }
  };
  let current = null; // { msg, taskId, result, question }
  const lastText = new Map(); // taskId -> latest completion_result text
  zoo.on("taskActive", () => (state = "busy"));
  for (const ev of ["taskIdle", "taskInteractive", "taskCompleted", "taskAborted", "taskResumable"]) {
    zoo.on(ev, () => (state = "idle"));
  }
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
      const q = mb.sendMessage(ws, AGENT, current.msg.from, `Zoo has a question about your request ${current.msg.id}:\n\n${message.text ?? ""}\n\nReply to THIS message to answer.`, {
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
      mb.heartbeat(ws, AGENT);
      if (current) {
        // Zoo stuck at an approval prompt for >20 s? Tell the requester once.
        if (current.pendingApproval && !current.approvalNotified && Date.now() - current.lastAt > 20000) {
          current.approvalNotified = true;
          mb.sendMessage(ws, AGENT, current.msg.from,
            `Zoo is waiting for a human approval click (${current.pendingApproval.kind}) on your request ${current.msg.id}:\n\n${current.pendingApproval.detail}`,
            { subject: "zoo-approval" });
          log(`approval wait notified to ${current.msg.from}`);
        }
        if (current.pendingApproval === null) current.approvalNotified = false;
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
      const next = mb.readInbox(ws, AGENT, { filter: (m) => !m.replyTo })[0];
      if (!next) return;
      mb.readInbox(ws, AGENT, { ack: true, filter: (m) => m.id === next.id });
      const text =
        `Request from ${next.from} via agent-bridge (message id ${next.id}). ` +
        `Work in ${ws}. Plain commands only: no pipes, no &&, no 2>&1. Do not run git. ` +
        `Finish with attempt_completion containing the full result.\n\n${next.body}`;
      current = { msg: next, taskId: null, question: null, lastAt: Date.now(), pendingApproval: null, approvalNotified: false };
      state = "busy";
      current.taskId = await zoo.startNewTask({ configuration: {}, text });
      log(`started Zoo task ${current.taskId} for ${next.from} message ${next.id}`);
    } catch (e) {
      log(`tick error: ${e && e.message ? e.message : e}`);
      if (current && !current.taskId) {
        try { mb.replyTo(ws, AGENT, current.msg.id, `ERROR: could not start a Zoo task: ${e.message}`); } catch {}
        current = null;
      }
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("agentBridge.status", () => {
      const agents = mb.listAgents(ws).map((a) => `${a.name} (last seen ${a.lastSeen})`).join(", ");
      vscode.window.showInformationMessage(`Agent bridge: ${current ? `working on ${current.msg.id}` : stackEmpty() || state === "idle" ? "Zoo idle — ready" : "waiting: Zoo has an open task (finish it or start a New Task)"} · agents: ${agents}`);
    }),
    { dispose: () => clearInterval(timer) }
  );

  // Announce: the bridge (and Zoo) are back.
  mb.heartbeat(ws, AGENT);
  try {
    mb.sendMessage(ws, AGENT, "*", "BRIDGE UP: Zoo is reachable via agent-bridge in this workspace. Use ask/send to 'zoo'.", { subject: "bridge-up" });
  } catch (e) {
    log(`announce failed: ${e.message}`);
  }
  log(`active for ${ws}`);
  timer = setInterval(tick, 1000);
}

function deactivate() {
  clearInterval(timer);
}

module.exports = { activate, deactivate };
