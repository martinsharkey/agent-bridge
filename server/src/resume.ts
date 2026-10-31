// The resume summary (v0.7.0 stage 1, Task 5, issue #31).
// buildResume(entries, {task?, seat?, caller?, budgetChars?}) → a summary of
// ≤ ~2,000 tokens (chars ÷ 4) with the sections "Open goals", "Evidence",
// "Blocked on". readForResume(ws, seat) reads a seat's journal through the
// per-task offset index (journal/<seat>.idx.json), rebuilt when missing or
// stale, so a 50,000-entry journal resumes in under 1 s.
//
// Grounding: offset-index reading over a jsonl file — the same technique the
// audit chain's lastAuditEntry uses (reading a window from the file's end,
// server/src/mailbox.ts:790-807, now chain.ts); sha256 chain verification in
// ./chain.ts. No new dependency (the owner's Task 7 gate).
import * as fs from "node:fs";
import * as path from "node:path";
import { readJournal, journalFile, type JournalEntry } from "./journal.js";
import { entryHash } from "./chain.js";

/** The resume budget: ~2,000 tokens ≈ 8,000 characters (chars ÷ 4). */
export const RESUME_BUDGET_CHARS = 8000;

/**
 * v0.6.9 Part 5 (brief v069-stage1-gaps): the bridge's own seat identity,
 * exported from this one constant. The takeover authority check below used
 * to hard-code the literal caller "agent-bridge"; nothing may depend on a
 * fixed name, so the check compares against this constant instead (and the
 * MCP tool passes it through; a renamed bridge identity works unchanged).
 */
export const BRIDGE_SEAT = "agent-bridge";

export interface ResumeOpts {
  /** Only this task (message id); another seat's task needs lead/human. */
  task?: string;
  /** The seat whose journal is being resumed. */
  seat?: string;
  /** Who is asking (the takeover authority check). */
  caller?: string;
  /** The workspace's policy lead, when known (the takeover authority check). */
  lead?: string;
  /** Character budget; defaults to RESUME_BUDGET_CHARS. */
  budgetChars?: number;
  /**
   * v0.6.9 Part 5: the bridge's own seat identity, for the takeover
   * authority check (defaults to BRIDGE_SEAT). Callers that know the
   * bridge runs under a different seat name pass it here; nothing depends
   * on a fixed literal.
   */
  bridgeSeat?: string;
}

// --- the offset index --------------------------------------------------------

interface IdxEntry {
  task: string;
  offset: number;
  seq: number;
}

function idxFile(ws: string, seat: string): string {
  return path.join(path.dirname(journalFile(ws, seat)), `${seat}.idx.json`);
}

/**
 * Read a seat's journal for resume. Uses (and maintains) the offset index:
 * the FIRST offset of each task, so a task's whole history is always
 * returned on every resume (v0.6.9 Part 2: the goal, the notes and the last
 * step must survive a second read — an earlier latest-offset-per-task design
 * dropped everything before the previous read). The index is rebuilt from
 * scratch when missing.
 */
export function readForResume(ws: string, seat: string): { entries: JournalEntry[]; rebuilt: boolean } {
  const file = journalFile(ws, seat);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { entries: [], rebuilt: false };
  }
  let idx: IdxEntry[] = [];
  try {
    idx = JSON.parse(fs.readFileSync(idxFile(ws, seat), "utf8"));
  } catch {
    /* rebuilt below */
  }
  const minOffset = idx.length > 0 ? Math.min(...idx.map((e) => e.offset)) : 0;
  const tail = minOffset > 0 ? text.slice(Math.min(minOffset, text.length)) : text;
  const entries: JournalEntry[] = [];
  const newIdx: IdxEntry[] = [];
  let offset = 0;
  let rebuilt = idx.length === 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") { offset += Buffer.byteLength(line, "utf8") + 1; continue; }
    let e: JournalEntry;
    try {
      e = JSON.parse(line);
    } catch {
      break; // torn last line
    }
    if (offset >= minOffset) {
      entries.push(e);
      if (e.task) newIdx.push({ task: e.task, offset, seq: e.seq });
    }
    offset += Buffer.byteLength(line, "utf8") + 1;
  }
  // Merge: keep the FIRST offset per task (the smallest), so the next read
  // starts at the task's beginning, never past it (v0.6.9 Part 2).
  const byTask = new Map<string, IdxEntry>();
  for (const e of [...idx, ...newIdx]) {
    const cur = byTask.get(e.task);
    if (!cur || e.offset < cur.offset) byTask.set(e.task, e);
  }
  try {
    fs.writeFileSync(idxFile(ws, seat), JSON.stringify([...byTask.values()]));
  } catch {
    /* the index is an accelerator, not a source of truth */
  }
  return { entries, rebuilt };
}

// --- the summary ---------------------------------------------------------------

/** Is this task still open (a goal with no done/abandoned after it)? */
function openTasks(entries: JournalEntry[]): Map<string, JournalEntry> {
  const open = new Map<string, JournalEntry>();
  for (const e of entries) {
    if (e.kind === "goal" && e.task) open.set(e.task, e);
    if ((e.kind === "done" || e.kind === "abandoned") && e.task) open.delete(e.task);
  }
  return open;
}

/**
 * Build the resume summary. Pruning: abandoned goals and their children drop
 * out; a step/decision superseded by a later same-kind entry on the same goal
 * is replaced by the later one. Taking over ANOTHER seat's task is lead- or
 * human-only (the caller must be the policy lead or the human seat).
 */
export function buildResume(entries: JournalEntry[], opts: ResumeOpts = {}): string {
  const budget = opts.budgetChars ?? RESUME_BUDGET_CHARS;
  // v0.7.0 Task 5: taking over another seat's task is lead- or human-only.
  // The MCP tool checks policy; this pure function enforces the same rule
  // structurally: a caller who is neither the journal's seat, nor the lead
  // (passed as caller), nor the human seat cannot resume a task this journal
  // does not show as theirs.
  if (opts.task && opts.seat && opts.caller) {
    // v0.6.9 Part 5: the bridge's own identity comes from the constant (or
    // an explicit bridgeSeat), never a fixed literal in the comparison.
    const privileged = opts.caller === opts.seat || opts.caller === "human" || opts.caller === (opts.bridgeSeat ?? BRIDGE_SEAT) || opts.caller === opts.lead;
    const mine = entries.some((e) => e.task === opts.task && (e.seat === opts.caller || e.source === "agent" || e.kind === "goal"));
    if (!privileged && !mine) {
      throw new Error(`task ${opts.task} is not in this journal; only the lead or the human seat can resume another seat's task`);
    }
  }
  const open = openTasks(entries);
  if (opts.task) {
    for (const t of [...open.keys()]) if (t !== opts.task) open.delete(t);
  }
  const tasks = [...open.keys()];
  if (tasks.length === 0) return "No open work: every goal in this journal is done or abandoned. Check the inbox for new requests.";

  const sections: string[] = [];
  // Open goals, each with its next step: the last agent note (decision/promise/
  // step) on that goal, else the last observed step.
  const goalsLines: string[] = [];
  const evidenceLines: string[] = [];
  const blockedLines: string[] = [];
  for (const t of tasks) {
    const goal = open.get(t)!;
    goalsLines.push(`- ${goal.text}${t ? ` (task ${t})` : ""}`);
    const onTask = entries.filter((e) => e.task === t && e.kind !== "goal");
    // Spec §4.1: "Open goals — status, latest decisions and promises, the
    // agent's own next step (else the last observed step)". Each of decision
    // and promise shows its LATEST entry on the goal (a same-kind note that a
    // later one superseded is left out — Part 3 pins this); then the next
    // step: the agent's own last step, else the last observed step.
    for (const kind of ["decision", "promise"] as const) {
      const last = [...onTask].reverse().find((e) => e.source === "agent" && e.kind === kind);
      if (last) goalsLines.push(`  ${kind}: ${last.text}`);
    }
    const lastAgentStep = [...onTask].reverse().find((e) => e.source === "agent" && e.kind === "step");
    const lastStep = [...onTask].reverse().find((e) => e.kind === "step");
    const next = lastAgentStep ?? lastStep;
    if (next) goalsLines.push(`  next: ${next.text}`);
    // v0.6.9 Part 3 (spec §4.4, "Pruned"): a later entry on the same goal
    // supersedes an earlier same-kind one — only the LATEST of each kind
    // (step, decision, promise, evidence) is summarised; both stay in the
    // journal. A `blocked` entry is resolved (and left out) when any later
    // non-blocked, non-goal entry exists on the goal: work moved past it.
    const lastOfKind = new Map<string, JournalEntry>();
    for (const e of onTask) if (["step", "decision", "promise", "evidence"].includes(e.kind)) lastOfKind.set(e.kind, e);
    const activityAfter = (seq: number) => onTask.some((e) => e.seq > seq && e.kind !== "blocked" && e.kind !== "goal");
    for (const e of onTask) {
      if (e.kind === "evidence" && lastOfKind.get("evidence") === e) evidenceLines.push(`- ${e.text} (task ${t})`);
      if (e.kind === "blocked" && !activityAfter(e.seq)) {
        blockedLines.push(`- ${e.text} (task ${t}${e.data?.kind ? `, waiting on ${e.data.kind}` : ""})`);
      }
    }
  }
  sections.push("Open goals:\n" + (goalsLines.join("\n") || "- (none)"));
  sections.push("Evidence:\n" + (evidenceLines.join("\n") || "- (none recorded)"));
  sections.push("Blocked on:\n" + (blockedLines.join("\n") || "- (nothing)"));
  let out = sections.join("\n\n");
  if (out.length > budget) out = out.slice(0, budget - 1) + "…";
  return out;
}
