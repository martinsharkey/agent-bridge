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
// v0.6.6 (PR #68 review): filling the chat and pressing Return through the
// OS is REMOVED. The press could land on an approval button, and nothing the
// bridge does may press approve or reject on the owner's behalf. Messages
// are delivered as a new task in the same panel, or the agent listens for
// itself ("listener" delivery).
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
 * a start without a later completion, "idle" if the last is a completion,
 * "unknown" if no recognized state event exists, plus the time of the last
 * line (ms) for quiet-period checks.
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
  return { state: last ?? "unknown", lastLineAt: lastTs };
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
 * without an editor: { api, ws, seat, mb, log, wake, readAgentState(), now(),
 * workspaceFolder, youAre(), instructions(), notify(text) }.
 * Returns { tick } — the caller runs tick() on its timer.
 */
function makeBobDoorbell(deps) {
  const { api, ws, seat, mb, log, wake } = deps;
  const now = deps.now || Date.now;
  // #201: per-seat doorbell setting from the workspace policy ("off" means
  // the seat reads its inbox on its own schedule; the doorbell never rings,
  // never acks, never starts a listener for it).
  const enabled = deps.doorbell !== "off";
  const requests = new Map(); // request id -> { attempts, nextAttemptAt, status }
  const state = { lastObserved: "unknown", ringCount: 0, lastRingAt: null, waitingRequestIds: [] };
  let pending = null; // { msg, deliveredAt, mode }

  async function deliverNewTask(msg, text) {
    await api.startTask({ content: text, mode: wake.mode, mask: `Bridge message from ${msg.from}`, workspaceFolder: deps.workspaceFolder });
    log(`bob: delivered ${msg.id} from ${msg.from} as a new task`);
    return "new-task";
  }

  async function deliver(msg) {
    // v0.6.6: always a new task in the same panel. The chat input is never
    // touched and no key is ever pressed.
    return deliverNewTask(msg, promptFor(msg, deps.youAre(), deps.instructions()));
  }

  // Delivery "listener": the agent listens for itself (the integration's
  // Agent Bridge mode runs wait_for_messages in its own chat), so the doorbell
  // never delivers a message. It only starts the listener: once when the agent
  // is first seen idle, and again whenever the agent is idle while requests
  // wait for it (the listener has stopped).
  // #201: never while the agent is busy in Agent mode — a listener task
  // cannot act then, it only folds or interrupts the work in progress. And
  // never in a loop: an unconfirmed listener start is retried only after the
  // request backoff, not every confirm window.
  let listenerStartedAt = 0;
  let listenerRetryAt = 0;
  async function tickListener(agent) {
    if (agent.state !== "idle" || now() - agent.lastLineAt < wake.quietMs) return;
    // A start is confirmed when the agent produced a log line after it (the
    // listener ran, or the agent worked). Once confirmed and quiet again, a
    // fresh start is allowed — the listener may legitimately have ended.
    if (listenerStartedAt && agent.lastLineAt > listenerStartedAt) {
      listenerStartedAt = 0;
      listenerRetryAt = 0;
    }
    const waiting = mb.readInbox(ws, seat, { filter: (m) => m.to === seat && !m.replyTo && !m.refusal }).length > 0;
    state.lastObserved = agent.state;
    state.waitingRequestIds = mb.readInbox(ws, seat, { filter: (m) => m.to === seat && !m.replyTo && !m.refusal }).map((m) => m.id);
    if (listenerStartedAt && !waiting) return;
    // #201 backoff: the previous start was never confirmed (no log line
    // within confirmMs), so wait out the request backoff before re-ringing —
    // re-ringing every tick was the interruption loop of the backoff issue.
    if (listenerStartedAt) {
      if (now() - listenerStartedAt < wake.confirmMs) return;
      // The start was never confirmed. Anchor the backoff at the moment the
      // confirm window expired, so a re-ring comes one backoff after the
      // failure — not every tick.
      listenerRetryAt = listenerStartedAt + wake.confirmMs;
      listenerStartedAt = 0;
    }
    if (listenerRetryAt && now() - listenerRetryAt < (wake.requestBackoffMs ?? wake.confirmMs)) return;
    await api.startTask({ content: wake.listenerPrompt, mode: wake.listenerMode, mask: "Agent Bridge: start listening", workspaceFolder: deps.workspaceFolder });
    state.ringCount++;
    state.lastRingAt = now();
    log(`bob: started the listener (mode ${wake.listenerMode})${waiting ? " because requests are waiting" : ""}`);
    listenerStartedAt = now();
    listenerRetryAt = 0;
  }

  async function tick() {
    // #201: "off" — the seat reads its inbox on its own schedule. Nothing is
    // rung, acked or delivered on its behalf.
    if (!enabled) return;
    const agent = deps.readAgentState();
    state.lastObserved = agent?.state ?? "unknown";
    if (!agent || agent.state === "unknown" || agent.state === "busy") return;
    if (wake.delivery === "listener") return tickListener(agent);
    if (pending) {
      // Confirm a delivery: the agent must start within confirmMs.
      if (agent.state === "busy" || agent.lastLineAt > pending.deliveredAt) {
        requests.delete(pending.msg.id);
        pending = null;
        return;
      }
      if (now() - pending.deliveredAt > wake.confirmMs) {
        const record = requests.get(pending.msg.id);
        if (record) {
          record.nextAttemptAt = now() + wake.requestBackoffMs;
          record.status = "unconfirmed";
        }
        log(`bob: ${pending.msg.id} not picked up within ${wake.confirmMs} ms`);
        pending = null;
        return;
      } else return;
    }
    if (agent.state !== "idle") return;
    if (now() - agent.lastLineAt < wake.quietMs) return;
    const broadcasts = mb.readInbox(ws, seat, { ack: true, filter: (m) => m.to !== seat });
    for (const b of broadcasts) log(`bob: broadcast from ${b.from} noted, not a task`);
    const waiting = mb.readInbox(ws, seat, { filter: (m) => m.to === seat && !m.replyTo && !m.refusal });
    state.waitingRequestIds = waiting.map((m) => m.id);
    const next = waiting.find((m) => {
      const rec = requests.get(m.id);
      return !rec || (rec.attempts < wake.maxAttempts && now() >= rec.nextAttemptAt);
    });
    if (!next) return;
    mb.readInbox(ws, seat, { ack: true, filter: (m) => m.id === next.id });
    const rec = requests.get(next.id) ?? { attempts: 0, nextAttemptAt: 0, status: "waiting" };
    rec.attempts++;
    rec.status = "ringing";
    requests.set(next.id, rec);
    const mode = await deliver(next);
    state.ringCount++;
    state.lastRingAt = now();
    pending = { msg: next, deliveredAt: now(), mode };
  }

  return {
    tick,
    snapshot() { return { ...state, waitingRequestIds: [...state.waitingRequestIds], requests: Object.fromEntries(requests) }; },
  };
}

/**
 * The OS permission monitor (macOS Accessibility for this editor), kept for
 * hosts that need an OS permission for their own wake path. Nothing can grant
 * it but the owner, so the monitor asks for it once per loss: the OS's own
 * prompt plus the settings pane opened at the right switch, a notice to the
 * owner, a bridge message to the lead. It re-checks on every verify() so a
 * later revocation, or the reset an editor update can cause, is noticed and
 * reported, and a restore too.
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
