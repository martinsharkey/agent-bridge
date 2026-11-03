/**
 * agent-bridge server/src/source-library/ledger.ts
 *
 * Hash-chained append-only ledger for the source library, at
 * `<workspace>/.agent-bridge/source-library/ledger.jsonl`.
 *
 * Ported from the approved prior art (issue #79 stage 2, spec §3.5):
 * `ledger.ts` (whole file). Changes from the prior art: the ledger path is
 * `.agent-bridge/source-library/ledger.jsonl` (not a product store), and
 * payload capture and mode come from configuration (the injected
 * LedgerOptions), not from a product-specific environment variable.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type LedgerEvent = "tool_call" | "retrieval" | "validation" | "handback" | "approval";

export interface LedgerEntry {
  seq: number;
  ts: string;
  sessionId: string;
  mode: string;
  event: LedgerEvent;
  summary: string;
  payloadSha256: string;
  payload?: unknown;
  prevHash: string;
  hash: string;
}

export interface AppendInput {
  sessionId: string;
  mode: string;
  event: LedgerEvent;
  summary: string;
  payload: unknown;
}

export interface VerifyResult {
  ok: boolean;
  entries: number;
  headHash: string;
  brokenAt?: number;
}

/**
 * Configuration for the ledger: `capturePayload` controls whether the full
 * payload is stored alongside its hash (default: hash only), and `mode` is
 * the mode string stamped on every entry this process writes.
 */
export interface LedgerOptions {
  capturePayload?: boolean;
  mode?: string;
}

const ZERO_HASH = "0".repeat(64);
const LOCK_RETRIES = 50;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_MS = 5000;

export function ledgerPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".agent-bridge", "source-library", "ledger.jsonl");
}

function lockPath(workspaceRoot: string): string {
  return path.join(path.dirname(ledgerPath(workspaceRoot)), "ledger.lock");
}

/**
 * Canonical JSON: object keys sorted recursively; arrays keep order. Matches
 * what JSON.stringify writes for the same value: keys whose value is
 * `undefined` are skipped (JSON.stringify drops them), and objects with a
 * toJSON method are pre-converted through it, so the hash never differs from
 * the stored JSON's own serialisation.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const obj = value as Record<string, unknown>;
  if (typeof obj.toJSON === "function") return JSON.stringify(obj) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function entryHash(entry: Omit<LedgerEntry, "hash">): string {
  return crypto
    .createHash("sha256")
    .update(entry.prevHash + canonicalJson(entry))
    .digest("hex");
}

/** Read raw non-empty lines of the ledger file (empty array when absent). */
function readLines(workspaceRoot: string): string[] {
  const file = ledgerPath(workspaceRoot);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

export function readLedger(workspaceRoot: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  for (const line of readLines(workspaceRoot)) {
    try {
      entries.push(JSON.parse(line) as LedgerEntry);
    } catch {
      // Tolerant read: unparsable (e.g. truncated) lines are skipped here;
      // verifyLedger is the strict integrity check and reports brokenAt.
    }
  }
  return entries;
}

/**
 * Acquire the exclusive append lock. `fs.openSync(..., "wx")` fails with
 * EEXIST when another process holds it; retry 50×20 ms; steal locks older
 * than 5 s (stale holder crashed without releasing).
 *
 * The holder writes a token (`<pid>:<random hex>`) into the lock file so a
 * later releaser can tell whether the lock on disk is still its own.
 *
 * Stale steal is atomic: instead of unlinking the stale lock (which lets
 * TWO stealers both see the lock gone and both create a fresh one), the
 * stealer RENAMES it to `<lock>.stale.<token>` — fs.renameSync succeeds for
 * exactly one stealer (the second fails with ENOENT, a plain retry) — and
 * then deletes the renamed file. One winner per steal.
 */
function acquireLock(workspaceRoot: string): { fd: number; token: string } {
  const lock = lockPath(workspaceRoot);
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    const token = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeFileSync(fd, token, "utf-8");
      } catch (writeErr: unknown) {
        // Cannot record the token (e.g. disk full): the lock would be
        // unidentifiable — close the handle and remove what we created.
        fs.closeSync(fd);
        try { fs.unlinkSync(lock); } catch { /* already gone */ }
        throw writeErr;
      }
      return { fd, token };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      // Stale lock: holder older than LOCK_STALE_MS cannot still be alive
      // within the retry budget — steal by atomic rename (one winner) and
      // retry immediately.
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          const stolen = `${lock}.stale.${token}`;
          fs.renameSync(lock, stolen);
          try { fs.unlinkSync(stolen); } catch { /* already gone */ }
          continue;
        }
      } catch {
        // Lock vanished between open and stat — plain retry.
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
  throw new Error(`source-library: could not acquire ledger lock after ${LOCK_RETRIES} retries: ${lock}`);
}

/**
 * Release the append lock. The lock file is unlinked ONLY when its content
 * still equals this holder's token — a lock taken over by (or left behind
 * by) someone else must survive.
 */
function releaseLock(holder: { fd: number; token: string }, workspaceRoot: string): void {
  const lock = lockPath(workspaceRoot);
  try {
    fs.closeSync(holder.fd);
  } finally {
    try {
      const current = fs.readFileSync(lock, "utf-8");
      if (current === holder.token) {
        fs.unlinkSync(lock);
      }
    } catch {
      // Already gone — nothing to release.
    }
  }
}

export function appendEntry(workspaceRoot: string, e: AppendInput, options?: LedgerOptions): LedgerEntry {
  const file = ledgerPath(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const lock = acquireLock(workspaceRoot);
  try {
    const lines = readLines(workspaceRoot);
    let seq = 1;
    let prevHash = ZERO_HASH;
    if (lines.length > 0) {
      let last: LedgerEntry;
      try {
        last = JSON.parse(lines[lines.length - 1]) as LedgerEntry;
      } catch {
        // Never silently continue the chain over corruption —
        // verify_ledger is the strict integrity check.
        throw new Error("ledger corrupt: last entry unparsable (run verify_ledger)");
      }
      if (typeof last?.seq !== "number" || typeof last?.hash !== "string") {
        throw new Error("ledger corrupt: last entry unparsable (run verify_ledger)");
      }
      seq = last.seq + 1;
      prevHash = last.hash;
    }

    // Payload capture comes from configuration (default: hash only).
    const captureFull = options?.capturePayload === true;
    const payloadSha256 = crypto.createHash("sha256").update(canonicalJson(e.payload)).digest("hex");

    const entry: Omit<LedgerEntry, "hash"> = {
      seq,
      ts: new Date().toISOString(),
      sessionId: e.sessionId,
      mode: options?.mode ?? e.mode,
      event: e.event,
      summary: e.summary,
      payloadSha256,
      ...(captureFull ? { payload: e.payload } : {}),
      prevHash,
    };
    const hash = entryHash(entry);
    const full: LedgerEntry = { ...entry, hash };

    fs.appendFileSync(file, `${JSON.stringify(full)}\n`, "utf-8");
    return full;
  } finally {
    releaseLock(lock, workspaceRoot);
  }
}

export function verifyLedger(workspaceRoot: string): VerifyResult {
  const lines = readLines(workspaceRoot);
  let prevHash = ZERO_HASH;

  const broken = (headHash: string, brokenAt: number): VerifyResult => ({
    ok: false,
    entries: lines.length,
    headHash,
    // Every failing branch reports the EXPECTED seq at the break, never the
    // (possibly missing or forged) one found on the line.
    brokenAt,
  });

  for (let i = 0; i < lines.length; i++) {
    const expectedSeq = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      // Truncated / corrupt line — report at its expected seq, never throw.
      return broken(prevHash, expectedSeq);
    }
    // Valid JSON but not a ledger entry object (null, a number, an array,
    // a string) is corruption too — report, never throw.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return broken(prevHash, expectedSeq);
    }
    const entry = parsed as LedgerEntry;
    if (entry.seq !== expectedSeq) {
      return broken(prevHash, expectedSeq);
    }
    if (entry.prevHash !== prevHash) {
      return broken(prevHash, expectedSeq);
    }
    if (typeof entry.hash !== "string") {
      return broken(prevHash, expectedSeq);
    }
    const { hash: _stored, ...rest } = entry;
    if (entryHash(rest) !== entry.hash) {
      return broken(prevHash, expectedSeq);
    }
    prevHash = entry.hash;
  }

  return { ok: true, entries: lines.length, headHash: lines.length > 0 ? prevHash : ZERO_HASH };
}
