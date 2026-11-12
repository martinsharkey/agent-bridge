// #147 (brief v0.7.12 Part 5): a torn journal tail is quarantined before the
// next append; verify fails on an unreadable middle line.
//
// Grounding for the crash model (same as journal.test.ts):
// - Torn write on crash: appendFileSync under a lock can still be interrupted
//   by process death mid-write, leaving a partial last line with no newline
//   (corpora/vendor/nodejs/fs.md, appendFileSync).
// - The bug: appendJournal glued the next entry onto the fragment, and
//   readJournal then stopped at the unreadable MIDDLE line, hiding every later
//   entry while verifyJournal still reported ok:true, torn:false.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const journalMod = await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href);
const { appendJournal, readJournal, verifyJournal, journalFile } = journalMod as any;

const ws = () => {
  const w = mkdtemp("ab-j147-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("#147: torn journal tail", () => {
  it("a torn tail is quarantined to <journal>.torn; both valid entries survive", () => {
    const w = ws();
    const a = appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "first entry", source: "bridge" });
    assert.ok(a, "first append");
    const file = journalFile(w, "zoo");
    // A crash mid-write: a partial JSON line with NO trailing newline.
    const fragment = '{"seq":2,"ts":"2026-11-12T00:00:00.0';
    fs.appendFileSync(file, fragment);
    const b = appendJournal(w, "zoo", { kind: "step", task: "t1", text: "after the crash", source: "agent" });
    assert.ok(b, "append after the torn tail");
    // The new entry chains from the last VALID entry, not the fragment.
    assert.strictEqual(b.seq, 2, `seq continues from the last valid entry (got ${b.seq})`);
    assert.strictEqual(b.prev, a.hash, "prev chains from the last valid entry");
    const r = readJournal(w, "zoo");
    assert.strictEqual(r.entries.length, 2, `both valid entries readable (got ${r.entries.length})`);
    assert.strictEqual(r.entries[0].text, "first entry");
    assert.strictEqual(r.entries[1].text, "after the crash");
    // The fragment was quarantined: a sidecar exists and holds it.
    const sidecar = `${file}.torn`;
    assert.ok(fs.existsSync(sidecar), `sidecar ${sidecar} exists`);
    const held = fs.readFileSync(sidecar, "utf8");
    // The sidecar line is JSON: the fragment appears escaped inside it.
    assert.ok(
      held.includes(fragment.replaceAll('"', '\\"')) || held.includes(fragment),
      `sidecar holds the fragment (got: ${held})`,
    );
    assert.match(held, /\d{4}-\d{2}-\d{2}T/, "sidecar carries a timestamp note");
    const v = verifyJournal(w, "zoo");
    assert.strictEqual(v.ok, true, JSON.stringify(v));
    // The journal itself no longer contains the fragment.
    assert.ok(!fs.readFileSync(file, "utf8").includes(fragment), "journal is clean of the fragment");
  });

  it("a missing final newline after a VALID last entry is repaired, not quarantined", () => {
    const w = ws();
    const a = appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "valid tail", source: "bridge" });
    const file = journalFile(w, "zoo");
    // Strip the final newline: the last entry is valid but unterminated.
    const raw = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, raw.replace(/\n$/, ""));
    const b = appendJournal(w, "zoo", { kind: "step", task: "t1", text: "next", source: "agent" });
    assert.ok(b, "append works");
    assert.strictEqual(b.seq, 2, `seq continues (got ${b.seq})`);
    assert.strictEqual(b.prev, a.hash, "chain continues");
    const r = readJournal(w, "zoo");
    assert.strictEqual(r.entries.length, 2, `both entries readable (got ${r.entries.length})`);
    assert.ok(fs.readFileSync(file, "utf8").endsWith("\n"), "file ends with a newline");
    assert.ok(!fs.existsSync(`${file}.torn`), "no sidecar for a valid tail");
    assert.strictEqual(verifyJournal(w, "zoo").ok, true);
  });

  it("a corrupt MIDDLE line makes verifyJournal fail, naming the line's byte offset", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "before", source: "bridge" });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "after", source: "agent" });
    const file = journalFile(w, "zoo");
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l: string) => l.trim() !== "");
    // Rebuild with a corrupt middle line between the two valid ones.
    const corrupt = '{"seq":99,"broken":';
    fs.writeFileSync(file, `${lines[0]}\n${corrupt}\n${lines[1]}\n`);
    const offset = Buffer.byteLength(`${lines[0]}\n`, "utf8");
    const v = verifyJournal(w, "zoo");
    assert.strictEqual(v.ok, false, `verify must fail (got ${JSON.stringify(v)})`);
    assert.ok(
      typeof v.reason === "string" && v.reason.includes(String(offset)),
      `reason names the byte offset ${offset} (got ${JSON.stringify(v.reason)})`,
    );
  });

  it("a clean journal still verifies ok and append still works", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "one", source: "bridge" });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "two", source: "agent" });
    const v = verifyJournal(w, "zoo");
    assert.strictEqual(v.ok, true, JSON.stringify(v));
    assert.strictEqual(v.entries, 2);
    const c = appendJournal(w, "zoo", { kind: "done", task: "t1", text: "three", source: "agent" });
    assert.ok(c && c.seq === 3, `append still works (got ${c?.seq})`);
    const v2 = verifyJournal(w, "zoo");
    assert.strictEqual(v2.ok, true, JSON.stringify(v2));
    assert.strictEqual(v2.entries, 3);
    const r = readJournal(w, "zoo");
    assert.strictEqual(r.entries.length, 3);
  });
});
