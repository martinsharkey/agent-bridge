// Agent Bridge: doorbell adapter for hosts whose agent exposes the "bob-api"
// surface (IBM Bob IDE). Bob has no roo-family task API, no idle events and no
// documented way to submit a chat message from outside, so this adapter uses
// what the host itself provides, all read from the installed extension:
//
// - exports of the agent extension (activate() return value, observed in
//   bob-code 2.3.0-insider.3 dist/extension.js): setChatContent(text, append)
//   fills the CURRENT chat's input box; startTask({content, mode, mask,
//   workspaceFolder}) opens a new task in the same panel.
// - the host's own view-focus command (registry `wake.focusCommand`).
// - the host's own log file, written per extension-host process
//   (<logsRoot>/<workspace>-<hash>/bob-<workspace>-p<pid>-<ts>.log, JSON lines
//   with module "ChatManager" and msg "Starting agent loop" / "Agent loop
//   completed"): the only observable busy/idle signal.
//
// Delivery "current-chat": fill the current chat, focus it, then press Enter
// through the OS (the chat webview has no submit message an extension can
// post). The press is made only when the agent is idle AND the owner has not
// touched the keyboard or mouse for `wake.userIdleMs`, so it never lands in
// something the owner is typing. If the press cannot be made (no Accessibility
// permission, non-macOS) or the agent does not start within
// `wake.confirmMs`, the configured fallback applies: "new-task" starts the
// request as a new task in the same panel; "prefill" leaves it in the input
// box and tells the owner.
//
// Every value that names the host (command id, delivery choice, timings)
// comes from the registry entry, never a constant here.

const fs = require("node:fs");
const path = require("node:path");

const LOOP_START = "Starting agent loop";
const LOOP_DONE = "Agent loop completed";

/** Newest log written by extension-host process `pid` under `logsRoot`, or null. */
function findHostLog(logsRoot, pid) {
  let best = null;
  let bestTime = -1;
  let dirs = [];
  try { dirs = fs.readdirSync(logsRoot); } catch { return null; }
  const tag = `-p${pid}-`;
  for (const d of dirs) {
    let files = [];
    try { files = fs.readdirSync(path.join(logsRoot, d)); } catch { continue; }
    for (const f of files) {
      if (!f.includes(tag) || !f.endsWith(".log")) continue;
      const p = path.join(logsRoot, d, f);
      let t = -1;
      try { t = fs.statSync(p).mtimeMs; } catch { continue; }
      if (t > bestTime) { best = p; bestTime = t; }
    }
  }
  return best;
}

/**
 * Agent state from the tail of its log: "busy" if the last agent-loop event is
 * a start without a later completion, "idle" if the last is a completion or
 * there is none, plus the time of the last line (ms) for quiet-period checks.
 */
function agentStateFromLog(text) {
  let last = null;
  let lastTs = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(rec.ts);
    if (!Number.isNaN(ts)) lastTs = ts;
    if (rec.module !== "ChatManager") continue;
    if (rec.msg === LOOP_START) last = "busy";
    else if (rec.msg === LOOP_DONE) last = "idle";
  }
  return { state: last === "busy" ? "busy" : "idle", lastLineAt: lastTs };
}

/** Read the last `bytes` of a file as text ("" on any error). */
function tail(file, bytes = 262144) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - bytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const s = buf.toString("utf8");
      return start > 0 ? s.slice(s.indexOf("\n") + 1) : s;
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

/** The text the agent receives for one bridge message. */
function promptFor(msg, youAre, instructions) {
  return [
    `Bridge message from ${msg.from} (id ${msg.id}).`,
    youAre,
    instructions,
    "Reply to the sender with the agent-bridge reply tool, quoting this message id.",
    "",
    msg.body,
  ].filter((s) => s !== undefined && s !== null).join("\n");
}

/**
 * One doorbell for a bob-api host. `deps` are injected so the logic is tested
 * without an editor: { api, ws, seat, mb, log, wake, focus(), pressEnter(),
 * userIdleMs(), readAgentState(), now(), workspaceFolder, youAre(),
 * instructions(), notify(text) }.
 * Returns { tick } — the caller runs tick() on its timer.
 */
function makeBobDoorbell(deps) {
  const { api, ws, seat, mb, log, wake } = deps;
  const now = deps.now || Date.now;
  let pending = null; // { msg, deliveredAt, mode }

  async function deliverNewTask(msg, text) {
    await api.startTask({ content: text, mode: wake.mode, mask: `Bridge message from ${msg.from}`, workspaceFolder: deps.workspaceFolder });
    log(`bob: delivered ${msg.id} from ${msg.from} as a new task`);
    return "new-task";
  }

  async function deliver(msg) {
    const text = promptFor(msg, deps.youAre(), deps.instructions());
    if (wake.delivery !== "current-chat") return deliverNewTask(msg, text);
    api.setChatContent(text, false);
    await deps.focus();
    const pressed = await deps.pressEnter();
    if (pressed.ok) {
      log(`bob: delivered ${msg.id} from ${msg.from} into the current chat`);
      return "current-chat";
    }
    log(`bob: could not press Enter (${pressed.error}); fallback ${wake.fallback}`);
    if (wake.fallback === "new-task") {
      api.setChatContent("", false);
      return deliverNewTask(msg, text);
    }
    deps.notify(`Bridge message from ${msg.from} is in Bob's chat input: press Enter to send it.`);
    return "prefill";
  }

  // Delivery "listener": the agent listens for itself (the integration's
  // Agent Bridge mode runs wait_for_messages in its own chat), so the doorbell
  // never delivers a message. It only starts the listener: once when the agent
  // is first seen idle, and again whenever the agent is idle while requests
  // wait for it (the listener has stopped).
  let listenerStartedAt = 0;
  async function tickListener(agent) {
    if (agent.state !== "idle" || now() - agent.lastLineAt < wake.quietMs) return;
    if (listenerStartedAt && now() - listenerStartedAt < wake.confirmMs) return;
    const waiting = mb.readInbox(ws, seat, { filter: (m) => m.to === seat && !m.replyTo && !m.refusal }).length > 0;
    if (listenerStartedAt && !waiting) return;
    await api.startTask({ content: wake.listenerPrompt, mode: wake.listenerMode, mask: "Agent Bridge: start listening", workspaceFolder: deps.workspaceFolder });
    log(`bob: started the listener (mode ${wake.listenerMode})${waiting ? " because requests are waiting" : ""}`);
    listenerStartedAt = now();
  }

  async function tick() {
    const agent = deps.readAgentState();
    if (wake.delivery === "listener") return tickListener(agent);
    if (pending) {
      // Confirm a current-chat delivery: the agent must start within confirmMs.
      if (agent.state === "busy" || agent.lastLineAt > pending.deliveredAt) { pending = null; return; }
      if (pending.mode === "current-chat" && now() - pending.deliveredAt > wake.confirmMs) {
        log(`bob: ${pending.msg.id} not picked up within ${wake.confirmMs} ms`);
        if (wake.fallback === "new-task") {
          api.setChatContent("", false);
          await deliverNewTask(pending.msg, promptFor(pending.msg, deps.youAre(), deps.instructions()));
        } else {
          deps.notify(`Bridge message from ${pending.msg.from} is waiting in Bob's chat input.`);
        }
        pending = null;
      }
      return;
    }
    if (agent.state !== "idle") return;
    if (now() - agent.lastLineAt < wake.quietMs) return;
    const broadcasts = mb.readInbox(ws, seat, { ack: true, filter: (m) => m.to !== seat });
    for (const b of broadcasts) log(`bob: broadcast from ${b.from} noted, not a task`);
    const next = mb.readInbox(ws, seat, { filter: (m) => m.to === seat && !m.replyTo && !m.refusal })[0];
    if (!next) return;
    if (wake.delivery === "current-chat" && (await deps.userIdleMs()) < wake.userIdleMs) return;
    mb.readInbox(ws, seat, { ack: true, filter: (m) => m.id === next.id });
    const mode = await deliver(next);
    pending = { msg: next, deliveredAt: now(), mode };
  }

  return { tick };
}

/**
 * The OS permission that the current-chat key press needs (macOS
 * Accessibility for this editor). Nothing can grant it but the owner, so the
 * monitor asks for it once per loss: the OS's own prompt plus the settings
 * pane opened at the right switch, a notice to the owner, a bridge message to
 * the lead. It re-checks on every verify() so a later revocation, or the reset
 * an editor update can cause, is noticed and reported, and a restore too.
 * deps: { check(): Promise<boolean>, request(): Promise<void>,
 *         record(status, action?), lost(), restored(), log }
 */
function makePermissionMonitor(deps) {
  let last; // undefined until the first check
  async function verify() {
    let ok = false;
    try { ok = await deps.check(); } catch { ok = false; }
    if (ok) {
      if (last !== true) deps.record("confirmed");
      if (last === false) { deps.log("bob: Accessibility permission restored"); deps.restored(); }
    } else if (last !== false) {
      deps.record("FAILED: Accessibility permission off", "owner: allow this editor in System Settings > Privacy & Security > Accessibility");
      deps.log("bob: Accessibility permission is off; asking the owner");
      try { await deps.request(); } catch (e) { deps.log(`bob: could not open the permission prompt: ${e && e.message ? e.message : e}`); }
      deps.lost();
    }
    last = ok;
    return ok;
  }
  return { verify, get granted() { return last; } };
}

module.exports = { makePermissionMonitor, findHostLog, agentStateFromLog, tail, promptFor, makeBobDoorbell, LOOP_START, LOOP_DONE };
