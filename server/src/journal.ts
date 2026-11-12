// The per-seat hash-chained journal (v0.7.0 stage 1, Task 1, issue #31).
// <workspace>/.agent-bridge/journal/<seat>.jsonl, append-only, hash-chained
// with the shared chain helper (./chain.ts, moved from mailbox.ts's audit
// trail). Entry: {seq, ts, prev, hash, seat, kind, task, parent?, refs?,
// text, source, data?}; kind = goal|step|evidence|decision|promise|blocked|
// done|abandoned; source = bridge|host|hook|agent.
//
// Grounding:
// - Node crypto sha256 / fs appendFileSync / openSync 'wx': corpora/vendor/
//   nodejs/crypto.md, nodejs/fs.md (see chain.ts's header).
// - Secret patterns: AWS access-key id and bearer tokens, the same shapes the
//   workspace's secret scanner pins (scripts/secret-scanner.ts).
import * as fs from "node:fs";
import * as path from "node:path";
import { canonical, entryHash, lastJsonlEntry, withLock } from "./chain.js";
import { bridgeRoot } from "./mailbox.js";

export type JournalKind = "goal" | "step" | "evidence" | "decision" | "promise" | "blocked" | "done" | "abandoned";
export type JournalSource = "bridge" | "host" | "hook" | "agent";

export interface JournalEntry {
  seq: number;
  ts: string;
  prev: string;
  hash: string;
  seat: string;
  kind: JournalKind;
  task?: string;
  parent?: string;
  refs?: string[];
  text: string;
  source: JournalSource;
  data?: Record<string, unknown>;
}

const GENESIS = "0".repeat(64);
/** The brief's entry text cap (Task 1): 4,096 characters. */
export const TEXT_CAP = 4096;
/** Outputs larger than this keep only sha256 + byte length (Task 1). */
const OUTPUT_INLINE_CAP = 512;

/** The journal file for a seat. */
export function journalFile(ws: string, seat: string): string {
  return path.join(bridgeRoot(ws), "journal", `${seat}.jsonl`);
}

/**
 * v0.6.9 Part 1 (#31, brief v069-stage1-gaps): the journal write-failure
 * record, `<workspace>/.agent-bridge/journal/write-failures.jsonl`. Spec §8:
 * "Journal write fails | The action proceeds; the failure is audited and
 * shown by doctor; never blocks the agent." One JSON line per failure:
 * {ts, seat, error}. Plain appendFileSync (best effort; never throws).
 */
export function journalWriteFailuresFile(ws: string): string {
  return path.join(journalDir(ws), "write-failures.jsonl");
}

/** Record a journal write failure (v0.6.9 Part 1). Best effort: never throws. */
export function recordJournalWriteFailure(ws: string, seat: string, error: unknown): void {
  try {
    const message = error instanceof Error ? `${error.message}` : String(error);
    fs.mkdirSync(journalDir(ws), { recursive: true });
    fs.appendFileSync(journalWriteFailuresFile(ws), `${JSON.stringify({ ts: new Date().toISOString(), seat, error: message })}\n`);
  } catch {
    // Recording the failure must never break the caller (spec §8).
  }
}

/** Read the recorded journal write failures (v0.6.9 Part 1); empty when none. */
export function readJournalWriteFailures(ws: string): Array<{ ts: string; seat: string; error: string }> {
  try {
    return fs
      .readFileSync(journalWriteFailuresFile(ws), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { ts: string; seat: string; error: string });
  } catch {
    return [];
  }
}

function journalDir(ws: string): string {
  return path.join(bridgeRoot(ws), "journal");
}

// --- secret redaction (never store credentials in a journal) ---------------

const REDACTIONS: Array<[RegExp, string]> = [
  [/AKIA[0-9A-Z]{16}/g, "AKIA[REDACTED]"],
  [/Bearer\s+[A-Za-z0-9\-_.~+\/]+=*/g, "Bearer [REDACTED]"],
  [/sk-[A-Za-z0-9]{20,}/g, "sk-[REDACTED]"],
];

function redactString(s: string): string {
  let out = s;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redactString(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = redactValue(val);
    return out;
  }
  return v;
}

/** Redact secrets in text and (recursively) in data. Exported for tests. */
export function redact(text: string, data?: Record<string, unknown>): { text: string; data?: Record<string, unknown> } {
  const outData = data === undefined ? undefined : (redactValue(data) as Record<string, unknown>);
  return { text: redactString(text), ...(outData !== undefined ? { data: outData } : {}) };
}

// --- appending --------------------------------------------------------------

export interface AppendInput {
  kind: JournalKind;
  text: string;
  source: JournalSource;
  task?: string;
  parent?: string;
  refs?: string[];
  data?: Record<string, unknown>;
}

/**
 * Append one entry to a seat's journal. Concurrent-safe (per-file lock);
 * never throws — a write failure returns null and doctor WARNs about it.
 */
export function appendJournal(ws: string, seat: string, input: AppendInput): JournalEntry | null {
  try {
    fs.mkdirSync(journalDir(ws), { recursive: true });
    const file = journalFile(ws, seat);
    return withLock(`${file}.lock`, () => {
      repairTornTail(file);
      const last = lastJsonlEntry<JournalEntry>(file);
      // 4,096-char text cap; a big data.output keeps only sha256 + bytes.
      let text = input.text;
      const data: Record<string, unknown> = { ...(input.data ?? {}) };
      if (typeof data.output === "string" && data.output.length > OUTPUT_INLINE_CAP) {
        data.outputSha256 = entryHash({ output: data.output });
        data.outputBytes = Buffer.byteLength(data.output, "utf8");
        delete data.output;
      }
      let truncated = false;
      if (text.length > TEXT_CAP) {
        text = text.slice(0, TEXT_CAP);
        truncated = true;
      }
      if (truncated) data.truncated = true;
      const { text: rText, data: rData } = redact(text, Object.keys(data).length > 0 ? data : undefined);
      const base: Omit<JournalEntry, "hash"> = {
        seq: (last?.seq ?? 0) + 1,
        ts: new Date().toISOString(),
        prev: last?.hash ?? GENESIS,
        seat,
        kind: input.kind,
        ...(input.task !== undefined ? { task: input.task } : {}),
        ...(input.parent !== undefined ? { parent: input.parent } : {}),
        ...(input.refs !== undefined ? { refs: input.refs } : {}),
        text: rText,
        source: input.source,
        ...(rData !== undefined ? { data: rData } : {}),
      };
      const entry = { ...base, hash: entryHash(base) } as JournalEntry;
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      return entry;
    });
  } catch (e) {
    // Journaling must not stop the bridge (spec §8); the failure is recorded
    // for doctor (v0.6.9 Part 1) and the action proceeds.
    recordJournalWriteFailure(ws, seat, e);
    return null;
  }
}

// --- torn-tail repair (#147) -------------------------------------------------

/**
 * #147 (brief v0.7.12 Part 5): before appending, check the file's tail. A
 * crash mid-write leaves a partial last line with no newline; the next append
 * would glue onto it and make every later entry unreadable. Under the lock:
 * - a tail after the last newline that is NOT valid JSON is moved to the
 *   sidecar `<journal>.torn` (appended, with a timestamp note) and the journal
 *   is truncated to the last newline;
 * - a missing final newline after a VALID last entry just gets the newline.
 * The journal keeps only whole, readable lines; nothing is silently lost —
 * the fragment is preserved in the sidecar.
 */
function repairTornTail(file: string): void {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return; // no file yet: nothing to repair
  }
  if (buf.length === 0 || buf[buf.length - 1] === 0x0a) return; // clean tail
  const lastNl = buf.lastIndexOf(0x0a);
  const tail = buf.subarray(lastNl + 1).toString("utf8"); // after the last newline
  const valid = tail.trim() !== "" && (() => { try { JSON.parse(tail); return true; } catch { return false; } })();
  if (valid) {
    fs.appendFileSync(file, "\n"); // valid entry, just unterminated
    return;
  }
  // A torn fragment: quarantine it, then truncate to the last newline.
  fs.appendFileSync(`${file}.torn`, `[torn tail quarantined ${new Date().toISOString()}] ${JSON.stringify({ fragment: tail })}\n`);
  fs.truncateSync(file, lastNl + 1);
}

// --- reading ----------------------------------------------------------------

export interface ReadResult {
  entries: JournalEntry[];
  /** True when the last line is not valid JSON (a torn write after a crash). */
  torn: boolean;
  /** Byte offsets of each entry's line, for the resume offset index. */
  offsets: number[];
  /** #147: byte offset of an unreadable MIDDLE line, when the read stopped at one. */
  unreadableOffset?: number;
}

/** Read a seat's journal. A torn LAST line is skipped (readers tolerate it);
 * a torn MIDDLE line (or any unreadable middle entry) ends the read there.
 * Entries are returned in `seq` order — never ts (clock skew, Task 1). */
export function readJournal(ws: string, seat: string): ReadResult {
  let text = "";
  try {
    text = fs.readFileSync(journalFile(ws, seat), "utf8");
  } catch {
    return { entries: [], torn: false, offsets: [] };
  }
  const lines = text.split("\n");
  const entries: JournalEntry[] = [];
  const offsets: number[] = [];
  let torn = false;
  let unreadableOffset: number | undefined;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineLen = Buffer.byteLength(line, "utf8") + 1;
    if (line.trim() === "") {
      offset += lineLen;
      continue;
    }
    let entry: JournalEntry;
    try {
      entry = JSON.parse(line) as JournalEntry;
    } catch {
      if (i === lines.length - 1) torn = true; // torn last line: skip, report
      else unreadableOffset = offset; // #147: name the middle line's offset
      break; // any earlier unreadable line ends the read
    }
    entries.push(entry);
    offsets.push(offset);
    offset += lineLen;
  }
  entries.sort((a, b) => a.seq - b.seq);
  return { entries, torn, offsets, ...(unreadableOffset !== undefined ? { unreadableOffset } : {}) };
}

/** A busy marker older than this is stale (the brief's Task 3: 30 minutes). */
export const BUSY_STALE_MS = 30 * 60 * 1000;

/**
 * v0.7.0 Task 3 (#31): true when the seat's last busy/idle marker (from host
 * hooks: UserPromptSubmit=busy, Stop=idle) is busy and younger than 30 min.
 * Consumers: the updater's idle wait and the auto-resume's owner-task check.
 */
export function seatBusy(ws: string, seat: string, now: number = Date.now()): boolean {
  const entries = readJournal(ws, seat).entries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const state = entries[i].data?.state;
    if (state === "busy") return now - Date.parse(entries[i].ts) < BUSY_STALE_MS;
    if (state === "idle") return false;
  }
  return false;
}

/**
 * v0.7.0 Task 2 (#31): the `note` tool's core. Pure (no MCP, no stdio), so
 * tests and the doorbell use exactly what the registered tool uses. No task
 * attaches the note to the seat's most recent open goal.
 */
export function toolNote(ws: string, seat: string, input: { kind: string; text: string; task?: string; refs?: string[] }): { seq: number } {
  const kinds = ["decision", "promise", "step", "blocked"];
  if (!kinds.includes(input.kind)) throw new Error(`kind must be one of ${kinds.join(", ")}`);
  if (!input.text || !input.text.trim()) throw new Error("text is required");
  let task = input.task;
  if (!task) {
    const entries = readJournal(ws, seat).entries;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].kind === "abandoned" || entries[i].kind === "done") break;
      if (entries[i].kind === "goal") { task = entries[i].task; break; }
    }
  }
  const entry = appendJournal(ws, seat, {
    kind: input.kind as JournalKind,
    ...(task ? { task } : {}),
    text: input.text,
    source: "agent",
    ...(input.refs ? { refs: input.refs } : {}),
  });
  if (!entry) throw new Error("could not append to the journal (see agent-bridge doctor)");
  return { seq: entry.seq };
}

/** Check a seat's chain. A torn last line is tolerated (not a break); an
 * unreadable MIDDLE line is not — it fails with the line's byte offset (#147). */
export function verifyJournal(ws: string, seat: string): { ok: boolean; entries: number; brokenAt?: number; reason?: string; torn?: boolean } {
  const { entries, torn, unreadableOffset } = readJournal(ws, seat);
  if (unreadableOffset !== undefined) {
    return { ok: false, entries: entries.length, reason: `unreadable line at byte offset ${unreadableOffset}`, torn };
  }
  let prev = GENESIS;
  let seq = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const { hash, ...rest } = entry;
    if (entry.prev !== prev) return { ok: false, entries: entries.length, brokenAt: i + 1, reason: "previous hash does not match", torn };
    if (entry.seq !== seq + 1) return { ok: false, entries: entries.length, brokenAt: i + 1, reason: `sequence ${entry.seq} after ${seq}`, torn };
    if (entryHash(rest as Record<string, unknown>) !== hash) return { ok: false, entries: entries.length, brokenAt: i + 1, reason: "entry altered", torn };
    prev = hash;
    seq = entry.seq;
  }
  return { ok: true, entries: entries.length, torn };
}
