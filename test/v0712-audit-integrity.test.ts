// #153 (v0.7.12 Part 8, review F12): the audit trail's integrity gaps.
// - (a) A forced audit write failure is recorded durably in a failure sidecar
//   (like the journal's write-failures.jsonl), doctor reports it, the next seq
//   accounts for the failure, and verifyAudit shows the gap (a missing seq).
// - (b) A secret pattern in a message body is redacted in the audit, reusing
//   the journal's existing redaction (no new pattern code).
//
// Models on test/v145-discover-authority.test.ts: the audit is read back
// through auditFile(ws); workspaces carry the init marker (#57).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
// #153: the names under test may not exist yet on the current code, so no new
// name is imported statically — the module must load and each test must fail
// on its own assertion, not at import time.
const mb: any = await import("../server/src/mailbox.js");
const doc: any = await import("../server/src/doctor.js");
const auditFile: (ws: string) => string = mb.auditFile;
const sendMessage: (...args: any[]) => any = mb.sendMessage;
const verifyAudit: (ws: string) => { ok: boolean; entries: number; brokenAt?: number; reason?: string } = mb.verifyAudit;
// The failure sidecar's path, from the module when it exports it, by hand otherwise.
const auditWriteFailuresFile: (ws: string) => string =
  mb.auditWriteFailuresFile ?? ((ws: string) => path.join(ws, ".agent-bridge", "audit", "write-failures.jsonl"));
// The recorded failures, from the module when it exports it, from the sidecar otherwise.
const readAuditWriteFailures: (ws: string) => Array<{ ts: string; error: string; failedSeq?: number }> =
  mb.readAuditWriteFailures ??
  ((ws: string) => {
    try {
      return fs
        .readFileSync(auditWriteFailuresFile(ws), "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  });
const checkAuditTrail: ((ws: string) => { status: string; detail: string }) | undefined = doc.checkAuditTrail;

const HERE = path.dirname(fileURLToPath(import.meta.url));

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
function tmpWs(): string {
  const ws = mkdtemp("ab-153-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return ws;
}

/** The audit trail's entries, parsed; empty when no audit file exists yet. */
function auditEntries(ws: string): any[] {
  try {
    return fs
      .readFileSync(auditFile(ws), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

describe("#153: audit write failures are durable, gapped and reported", () => {
  it("(a) a forced audit write failure: the sidecar records it, the next seq skips it, verify shows the gap, doctor reports it", () => {
    const ws = tmpWs();
    // A healthy start: entries land and the chain verifies.
    sendMessage(ws, "alice", "bob", "first message");
    const before = verifyAudit(ws);
    assert.ok(before.ok, `chain ok before the failure: ${JSON.stringify(before)}`);
    assert.ok(before.entries > 0, "entries were written");
    assert.strictEqual(readAuditWriteFailures(ws).length, 0, "no failure recorded yet");
    assert.ok(!fs.existsSync(auditWriteFailuresFile(ws)), "no failure sidecar yet");

    // Force the failure: the audit file becomes read-only (owner loses the
    // write bit; POSIX denies the append with EACCES for a non-root owner).
    // The file stays readable, so the failed append's attempted seq is still
    // the real last seq + 1 — the gap the next append must account for.
    const file = auditFile(ws);
    const lastSeqBefore = auditEntries(ws).at(-1)?.seq as number;
    fs.chmodSync(file, 0o444);
    sendMessage(ws, "alice", "bob", "second message"); // the audit append fails; the message itself is still sent
    fs.chmodSync(file, 0o666);

    // The failure is recorded durably in the sidecar, naming the attempted seq.
    const failures = readAuditWriteFailures(ws);
    assert.strictEqual(failures.length, 1, `exactly one audit write failure recorded: ${JSON.stringify(failures)}`);
    assert.strictEqual(failures[0].failedSeq, lastSeqBefore + 1, "the failure names the seq it would have taken");
    assert.ok(typeof failures[0].error === "string" && failures[0].error.length > 0, "the failure names its error");
    assert.ok(typeof failures[0].ts === "string", "the failure is timestamped");

    // doctor reports it.
    assert.ok(typeof checkAuditTrail === "function", "doctor exports checkAuditTrail");
    const check = checkAuditTrail(ws);
    assert.strictEqual(check.status, "FAIL", `doctor FAILs on the audit write failure: ${JSON.stringify(check)}`);
    assert.match(check.detail, /audit write failure/i, `doctor names the failure: ${check.detail}`);

    // The next append accounts for the failure: its seq skips the lost one.
    sendMessage(ws, "alice", "bob", "third message");
    const entries = auditEntries(ws);
    const seqs = entries.map((e) => e.seq);
    assert.ok(seqs.includes(lastSeqBefore + 2), `the post-failure entry skips the lost seq (${lastSeqBefore + 1}): ${JSON.stringify(seqs)}`);
    assert.ok(!seqs.includes(lastSeqBefore + 1), `the lost seq ${lastSeqBefore + 1} is a visible gap: ${JSON.stringify(seqs)}`);

    // verify shows the gap.
    const after = verifyAudit(ws);
    assert.ok(!after.ok, `verify fails on the gap: ${JSON.stringify(after)}`);
    assert.match(after.reason ?? "", /sequence/i, `verify names the missing seq: ${JSON.stringify(after)}`);
  });

  it("(b) a secret pattern in a message body is redacted in the audit", () => {
    const ws = tmpWs();
    const skKey = "sk-abcdefghijklmnopqrstuvwxyz012345"; // 20+ chars after sk-
    const bearer = "Bearer abcdefGHijklMNOpqrs123";
    sendMessage(ws, "alice", "bob", `here are the credentials: ${skKey} and ${bearer}`);
    const sent = auditEntries(ws).filter((e) => e.event === "message-sent");
    assert.ok(sent.length > 0, "the message-sent event is audited");
    const raw = JSON.stringify(sent);
    assert.ok(!raw.includes(skKey), `the sk- key is not in the audit: ${raw}`);
    assert.ok(!raw.includes("Bearer abcdefGHijklMNopqrs123"), `the bearer token is not in the audit: ${raw}`);
    assert.ok(raw.includes("sk-[REDACTED]"), `the sk- key is redacted: ${raw}`);
    assert.ok(raw.includes("Bearer [REDACTED]"), `the bearer token is redacted: ${raw}`);
    // The chain still verifies over the redacted entries.
    const v = verifyAudit(ws);
    assert.ok(v.ok, `the chain verifies over redacted entries: ${JSON.stringify(v)}`);
  });
});
