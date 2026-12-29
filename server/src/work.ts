// #231: the work queue. Agents claim packages under a lease and check in with the
// bridge directly; no agent hands work out, and no agent has to remember who holds
// what. State is one file, <workspace>/.agent-bridge/work/packages.json, changed
// only under a lock.
//
// A claim carries a leaseId. A check-in renews the lease. A package whose lease
// expired more than GRACE_MINUTES ago can be claimed by someone else, which
// issues a new leaseId, so a late write from the old holder is refused.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withLock } from "./chain.js";
import { appendAudit, bridgeRoot, listAgents, readInbox, sendMessage } from "./mailbox.js";
import { loadPolicy } from "./policy.js";

export const DEFAULT_LEASE_MINUTES = 30;
export const MAX_LEASE_MINUTES = 24 * 60;
export const GRACE_MINUTES = 5;
export const DEFAULT_POLL_MINUTES = 15;
const WAKE_SUBJECT = "work-waiting";
// Not agents: there is nobody to wake behind these names.
const NOT_AGENTS = new Set(["human", "owner", "bridge", "agent-bridge"]);

export interface Checkpoint { at: string; seat: string; note: string }
export interface WorkPackage {
  id: string;
  title: string;
  body: string;
  leaseMinutes: number;
  status: "queued" | "claimed" | "done";
  addedBy: string;
  addedAt: string;
  holder?: string;
  leaseId?: string;
  expiresAt?: string;
  /** When the holder last claimed or checked in. */
  checkedAt?: string;
  checkpoints: Checkpoint[];
}

const workDir = (ws: string) => path.join(bridgeRoot(ws), "work");
const stateFile = (ws: string) => path.join(workDir(ws), "packages.json");

function read(ws: string): WorkPackage[] {
  const file = stateFile(ws);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  try {
    const list = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error("not a list");
    return list as WorkPackage[];
  } catch (e) {
    throw new Error(`work queue ${file} is unreadable (${(e as Error).message}); repair or remove it`);
  }
}

/** Read, change and write the queue under its lock. */
function change<T>(ws: string, fn: (list: WorkPackage[]) => T): T {
  fs.mkdirSync(workDir(ws), { recursive: true });
  return withLock(path.join(workDir(ws), "lock"), () => {
    const list = read(ws);
    const result = fn(list);
    const tmp = `${stateFile(ws)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
    fs.renameSync(tmp, stateFile(ws));
    return result;
  });
}

const iso = (ms: number) => new Date(ms).toISOString();
const minutes = (value: number | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0 || value > MAX_LEASE_MINUTES) throw new Error(`lease minutes must be between 1 and ${MAX_LEASE_MINUTES}`);
  return value;
};
const lapsed = (p: WorkPackage, now: number) => p.status === "claimed" && now > Date.parse(p.expiresAt ?? "") + GRACE_MINUTES * 60_000;

function held(list: WorkPackage[], seat: string, id: string, leaseId: string): WorkPackage {
  const p = list.find((x) => x.id === id);
  if (!p) throw new Error(`no work package ${id}`);
  if (p.status !== "claimed" || p.holder !== seat || p.leaseId !== leaseId) {
    throw new Error(`work package ${id} is no longer yours; stop working on it and call work_claim`);
  }
  return p;
}

const nextStep = (p: WorkPackage) =>
  `Work on ${p.id}. After each step call work_checkin with id, leaseId and a note of what is done and what is next; ` +
  `check in at least every ${p.leaseMinutes} minutes. When the whole package is finished and checked, call work_done.`;

export function addWork(ws: string, by: string, item: { id: string; title: string; body?: string; leaseMinutes?: number }, now = Date.now()) {
  const policy = loadPolicy(ws);
  const lead = policy.error ? undefined : policy.policy?.lead;
  if (lead && by !== lead && by !== "human") throw new Error(`only the policy lead (${lead}) or the human seat can add work`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(item.id)) throw new Error("work id: letters, digits, '.', '_' or '-', at most 64 characters");
  const added: WorkPackage = {
    id: item.id,
    title: item.title,
    body: item.body ?? "",
    leaseMinutes: minutes(item.leaseMinutes, DEFAULT_LEASE_MINUTES),
    status: "queued",
    addedBy: by,
    addedAt: iso(now),
    checkpoints: [],
  };
  change(ws, (list) => {
    if (list.some((p) => p.id === added.id)) throw new Error(`work package ${added.id} already exists`);
    list.push(added);
  });
  appendAudit(ws, { event: "work-added", seat: by, pid: process.pid, workId: added.id });
  return added;
}

/** The package this seat holds, else the oldest one that is queued or lapsed. */
export function claimWork(ws: string, seat: string, now = Date.now()) {
  const claimed = change(ws, (list) => {
    const mine = list.find((p) => p.status === "claimed" && p.holder === seat);
    const p = mine ?? list.find((x) => x.status === "queued" || lapsed(x, now));
    if (!p) return null;
    const from = p.holder;
    if (!mine) Object.assign(p, { status: "claimed", holder: seat, leaseId: crypto.randomUUID() });
    p.expiresAt = iso(now + p.leaseMinutes * 60_000);
    p.checkedAt = iso(now);
    return { p, from: mine ? undefined : from };
  });
  clearWake(ws, seat);
  if (!claimed) return { package: null, leaseId: null, next: "No work is waiting. Call read_inbox, then work_claim again later." };
  const { p, from } = claimed;
  appendAudit(ws, { event: "work-claimed", seat, pid: process.pid, workId: p.id, ...(from ? { takenFrom: from } : {}) });
  const resume = p.checkpoints.length ? "Read the checkpoints first and do not repeat finished steps. " : "";
  return { package: p, leaseId: p.leaseId as string, next: resume + nextStep(p) };
}

export function checkInWork(ws: string, seat: string, at: { id: string; leaseId: string; note?: string; extendMinutes?: number }, now = Date.now()) {
  const p = change(ws, (list) => {
    const found = held(list, seat, at.id, at.leaseId);
    found.expiresAt = iso(now + minutes(at.extendMinutes, found.leaseMinutes) * 60_000);
    found.checkedAt = iso(now);
    if (at.note) found.checkpoints.push({ at: iso(now), seat, note: at.note });
    return found;
  });
  clearWake(ws, seat);
  return { package: p, leaseId: at.leaseId, next: nextStep(p) };
}

export function completeWork(ws: string, seat: string, at: { id: string; leaseId: string; note: string }, now = Date.now()) {
  const p = change(ws, (list) => {
    const found = held(list, seat, at.id, at.leaseId);
    found.status = "done";
    found.checkpoints.push({ at: iso(now), seat, note: at.note });
    delete found.leaseId;
    delete found.expiresAt;
    return found;
  });
  appendAudit(ws, { event: "work-done", seat, pid: process.pid, workId: p.id });
  return { package: p, next: "Call work_claim for the next package." };
}

/** Every package, without leaseIds: only the holder may act on a claim. */
export function listWork(ws: string, now = Date.now()) {
  return read(ws).map(({ leaseId: _leaseId, ...p }) => ({ ...p, lapsed: lapsed(p, now) }));
}

/** A wake message has done its job once the seat calls the queue. */
function clearWake(ws: string, seat: string): void {
  readInbox(ws, seat, { ack: true, filter: (m) => m.subject === WAKE_SUBJECT });
}

/**
 * Send a wake message to each agent that should be looking at the queue and is
 * not: idle while work is waiting, or holding a package and silent. It arrives
 * as an ordinary message, so whatever already wakes that seat (doorbell or wake
 * hook) starts it. At most one per seat per interval, and never a second while
 * the first is unread. Safe to call from any number of processes.
 */
export function wakeIdle(ws: string, now = Date.now()): string[] {
  const policy = loadPolicy(ws);
  const every = (policy.error ? undefined : policy.policy?.work?.pollMinutes) ?? DEFAULT_POLL_MINUTES;
  if (every <= 0 || !fs.existsSync(stateFile(ws))) return [];
  const gap = every * 60_000;
  const nudgeFile = path.join(workDir(ws), "nudges.json");
  return change(ws, (list) => {
    const waiting = list.filter((p) => p.status === "queued" || lapsed(p, now)).length;
    let last: Record<string, number> = {};
    try {
      last = JSON.parse(fs.readFileSync(nudgeFile, "utf8"));
    } catch {
      /* none yet, or damaged: waking once more is harmless */
    }
    const woken: string[] = [];
    for (const agent of listAgents(ws)) {
      const seat = agent.name;
      if (NOT_AGENTS.has(seat) || seat.endsWith("-front") || agent.inflight) continue;
      if (now - (last[seat] ?? 0) < gap) continue;
      const mine = list.find((p) => p.status === "claimed" && p.holder === seat && !lapsed(p, now));
      let body: string;
      if (mine) {
        if (now - Date.parse(mine.checkedAt ?? mine.addedAt) < gap) continue;
        body = `You hold work package ${mine.id} and have not checked in for ${every} minutes. Call work_claim to get your leaseId and checkpoints, then work_checkin and carry on.`;
      } else {
        if (!waiting) continue;
        body = `${waiting} work package${waiting === 1 ? " is" : "s are"} waiting. If you are free, call work_claim.`;
      }
      if (readInbox(ws, seat, { filter: (m) => m.subject === WAKE_SUBJECT }).length) continue;
      sendMessage(ws, "agent-bridge", seat, body, { subject: WAKE_SUBJECT });
      last[seat] = now;
      woken.push(seat);
    }
    fs.writeFileSync(nudgeFile, JSON.stringify(last));
    return woken;
  });
}
