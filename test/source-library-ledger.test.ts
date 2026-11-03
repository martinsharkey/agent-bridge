// Source library, stage 2 Step A (#79; spec §4 test 20): the hash-chained
// ledger. Append, verify, a truncated last line and a tampered entry each
// report as in the original (ported tests); the ledger file lives under
// .agent-bridge/source-library/. Ports of the original ledger behaviour
// (prior art ledger.ts, whole file).
//
// Why this fails before Step A: server/src/source-library/ledger.ts does not
// exist, so `appendEntry` / `verifyLedger` / `canonicalJson` cannot be
// imported (module not found).
//
// Why it passes after: the port implements the append-only JSONL ledger with
// canonical JSON hashing, the exclusive lock with stale stealing and token
// release, and strict verification reporting the first broken seq — at
// <ws>/.agent-bridge/source-library/ledger.jsonl, with payload capture from
// configuration.
//
// Review round 2 additions (why they fail before the fixes):
// - a null JSON line threw a TypeError out of verifyLedger (item 3) and a
//   seq gap reported the FOUND seq as brokenAt, not the expected one;
// - a tampered middle entry with a recomputed stand-alone hash was caught
//   only by the prevHash chain check on the NEXT entry;
// - a prevHash break reported the broken entry's own seq;
// - stealing a stale lock by unlink let two stealers both win (item 4);
// - canonicalJson hashed `{a: undefined}` as `{"a":null}` while
//   JSON.stringify drops the key, so a stored entry could fail verify, and
//   objects with toJSON serialised differently from JSON.stringify.
// They pass after: verifyLedger guards non-objects, always returns
// brokenAt = the expected seq and never throws; acquireLock steals by
// atomic rename (one winner); canonicalJson skips undefined values and
// honours toJSON, matching JSON.stringify.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

describe("source library test 20: the hash-chained ledger", () => {
  it("the ledger file lives under .agent-bridge/source-library/", async () => {
    const { ledgerPath, appendEntry } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-path");
    const entry = appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "first", payload: { a: 1 } });
    const file = ledgerPath(ws);
    assert.strictEqual(file, path.join(ws, ".agent-bridge", "source-library", "ledger.jsonl"));
    assert.ok(fs.existsSync(file), "ledger file not created");
    assert.strictEqual(entry.seq, 1);
    assert.strictEqual(entry.prevHash, "0".repeat(64));
    assert.ok(/^[0-9a-f]{64}$/.test(entry.hash), "entry hash is not sha256 hex");
    // Payload capture defaults to hash only: no payload field stored.
    const stored = JSON.parse(fs.readFileSync(file, "utf8").trim());
    assert.strictEqual(stored.payload, undefined);
    assert.strictEqual(stored.payloadSha256.length, 64);
  });

  it("append chains entries and verify passes", async () => {
    const { appendEntry, verifyLedger } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-verify");
    const e1 = appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "retrieval", summary: "one", payload: { q: "harbours" } });
    const e2 = appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "validation", summary: "two", payload: { ok: true } });
    assert.strictEqual(e2.seq, 2);
    assert.strictEqual(e2.prevHash, e1.hash);
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.entries, 2);
    assert.strictEqual(result.headHash, e2.hash);
  });

  it("payload capture from configuration stores the payload too", async () => {
    const { appendEntry, verifyLedger, readLedger } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-capture");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "retrieval", summary: "captured", payload: { q: "lanterns" } }, { capturePayload: true, mode: "configured-mode" });
    const entries = readLedger(ws);
    assert.strictEqual(entries.length, 1);
    assert.deepStrictEqual(entries[0].payload, { q: "lanterns" });
    assert.strictEqual(entries[0].mode, "configured-mode");
    assert.strictEqual(verifyLedger(ws).ok, true);
  });

  it("a truncated last line reports brokenAt and ok:false", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-trunc");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    const file = ledgerPath(ws);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
    fs.writeFileSync(file, lines[0] + "\n" + lines[1].slice(0, 20) + "\n");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.entries, 2);
    assert.strictEqual(result.brokenAt, 2);
  });

  it("a tampered entry reports brokenAt and ok:false", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-tamper");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    const file = ledgerPath(ws);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
    const tampered = JSON.parse(lines[1]);
    tampered.summary = "quietly changed"; // hash NOT recomputed — must be caught
    lines[1] = JSON.stringify(tampered);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.brokenAt, 2);
  });

  it("a tampered MIDDLE entry with a stand-alone recomputed hash is still caught by the chain", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-mid");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    const e3 = appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "three", payload: { c: 3 } });
    const file = ledgerPath(ws);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
    // Rewrite entry 2's summary AND recompute its own hash so entry 2 alone
    // looks self-consistent — only entry 3's prevHash can catch it.
    const mid = JSON.parse(lines[1]);
    mid.summary = "quietly changed";
    const { createHash } = await import("node:crypto");
    const { canonicalJson } = await import("../server/src/source-library/ledger.js");
    const rehashed = { ...mid };
    delete rehashed.hash;
    mid.hash = createHash("sha256").update(mid.prevHash + canonicalJson(rehashed)).digest("hex");
    lines[1] = JSON.stringify(mid);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, false);
    // Entry 2 is internally consistent, so the break shows at entry 3,
    // whose prevHash no longer matches entry 2's (recomputed) hash.
    assert.strictEqual(result.brokenAt, 3);
    assert.notStrictEqual(e3.prevHash, mid.hash);
  });

  it("a broken prevHash link reports the entry's expected seq", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-prev");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    const file = ledgerPath(ws);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
    const entry = JSON.parse(lines[1]);
    entry.prevHash = "f".repeat(64); // chain link forged
    lines[1] = JSON.stringify(entry);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.brokenAt, 2);
  });

  it("a seq gap reports the EXPECTED seq, not the found one", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-gap");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    const file = ledgerPath(ws);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
    const entry = JSON.parse(lines[1]);
    entry.seq = 7; // a gap: entry claims seq 7 where 2 is expected
    lines[1] = JSON.stringify(entry);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, false);
    // Before the fix this reported brokenAt 7 (the found seq); the expected
    // seq at the break is 2.
    assert.strictEqual(result.brokenAt, 2);
  });

  it("a line of valid JSON that is not an object (null, a number, an array) never throws and reports the expected seq", async () => {
    const { appendEntry, verifyLedger, ledgerPath } = await import("../server/src/source-library/ledger.js");
    for (const [bad, name] of [["null", "null"], ["5", "number"], ["[1,2]", "array"]] as const) {
      const ws = scratch("sl20-nonobj");
      appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
      const file = ledgerPath(ws);
      const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
      fs.writeFileSync(file, lines[0] + "\n" + bad + "\n");
      // Before the fix: null/5 threw (reading .seq of a non-object) or
      // reported brokenAt undefined.
      const result = verifyLedger(ws);
      assert.strictEqual(result.ok, false, name);
      assert.strictEqual(result.brokenAt, 2, name);
    }
  });

  it("a stale lock is stolen and appending succeeds; the steal leaves no lock behind", async () => {
    const { appendEntry, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-stale");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    const lock = path.join(ws, ".agent-bridge", "source-library", "ledger.lock");
    // A stale lock: a holder that crashed >5 s ago without releasing.
    fs.writeFileSync(lock, "1234:deadbeefdeadbeef", "utf8");
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    // Before the fix, a steal by unlink could race a second stealer into
    // both holding the lock; with the atomic-rename steal exactly one
    // process wins. Here: the append must simply succeed over the stale
    // lock, and afterwards no lock file (and no .stale. leftover) remains.
    const e2 = appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    assert.strictEqual(e2.seq, 2, "append over a stale lock failed");
    assert.ok(!fs.existsSync(lock), "lock file left behind after steal");
    const leftovers = fs.readdirSync(path.dirname(lock)).filter((f) => f.startsWith("ledger.lock"));
    assert.deepStrictEqual(leftovers, [], `stale-lock leftovers: ${leftovers.join(", ")}`);
  });

  it("appending over corruption refuses to continue the chain", async () => {
    const { appendEntry, ledgerPath } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-corrupt");
    appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "one", payload: { a: 1 } });
    const file = ledgerPath(ws);
    fs.appendFileSync(file, "not json at all\n", "utf8");
    assert.throws(() => {
      appendEntry(ws, { sessionId: "s1", mode: "source-library", event: "tool_call", summary: "two", payload: { b: 2 } });
    }, /ledger corrupt/);
  });

  it("canonical JSON sorts keys recursively, skips undefined and honours toJSON", async () => {
    const { canonicalJson } = await import("../server/src/source-library/ledger.js");
    assert.strictEqual(
      canonicalJson({ b: 1, a: { d: [3, 2], c: "x" } }),
      '{"a":{"c":"x","d":[3,2]},"b":1}'
    );
    // Two objects with the same content in different key order hash equally.
    assert.strictEqual(canonicalJson({ x: 1, y: 2 }), canonicalJson({ y: 2, x: 1 }));
    // undefined values are dropped, exactly as JSON.stringify drops them
    // (before the fix canonicalJson wrote {"a":null} and the hash of a
    // stored entry could diverge from its own serialisation).
    assert.strictEqual(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
    assert.strictEqual(JSON.stringify({ a: undefined, b: 1 }), '{"b":1}');
    // toJSON is honoured, matching JSON.stringify.
    const withToJson = { toJSON: () => "serialised" } as unknown as Record<string, unknown>;
    assert.strictEqual(canonicalJson(withToJson), JSON.stringify(withToJson));
  });

  it("an empty or absent ledger verifies as ok with the zero hash", async () => {
    const { verifyLedger } = await import("../server/src/source-library/ledger.js");
    const ws = scratch("sl20-empty");
    const result = verifyLedger(ws);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.entries, 0);
    assert.strictEqual(result.headHash, "0".repeat(64));
  });
});
