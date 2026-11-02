// v0.6.9 Part 1 (brief v069-stage1-gaps): doctor reports journal write
// failures. Spec §8: "Journal write fails | The action proceeds; the failure
// is audited and shown by doctor; never blocks the agent." The brief sharpens
// it: doctor FAILs, naming the seat, the time and the error.
// Test shape (the brief's own): make the journal file read-only, attempt an
// append, and check that doctor FAILs.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const journalMod = await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href);
const { appendJournal, verifyJournal, journalFile, journalWriteFailuresFile } = journalMod as any;
const doctorMod = await import(pathToFileURL(path.join(root, "server", "src", "doctor.ts")).href);
const { checkJournals } = doctorMod as any;

const ws = () => {
  const w = mkdtemp("ab-v069-jd-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("v0.6.9 Part 1: doctor reports journal write failures", () => {
  it("a failed append records the seat, the time and the error; doctor FAILs on it", () => {
    const w = ws();
    const okEntry = appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "goal", source: "bridge" });
    assert.ok(okEntry, "the healthy append works");
    // The failure route: a read-only journal file. appendFileSync opens with
    // 'a', which needs write permission — chmod 0444 makes it EACCES.
    const file = journalFile(w, "zoo");
    fs.chmodSync(file, 0o444);
    const failed = appendJournal(w, "zoo", { kind: "step", task: "t1", text: "nope", source: "agent" });
    fs.chmodSync(file, 0o644); // restore before any read
    assert.strictEqual(failed, null, "a failed append returns null (the action proceeds; spec §8)");
    assert.strictEqual(verifyJournal(w, "zoo").ok, true, "the journal itself is still whole");
    // The failure was recorded, with seat, time and error.
    const failures = fs.readFileSync(journalWriteFailuresFile(w), "utf8").trim().split("\n").map((l: string) => JSON.parse(l));
    assert.strictEqual(failures.length, 1, "one write failure recorded");
    assert.strictEqual(failures[0].seat, "zoo", "names the seat");
    assert.ok(!Number.isNaN(Date.parse(failures[0].ts)), `a parsable time (got ${failures[0].ts})`);
    assert.ok(failures[0].error.length > 0, "names the error");
    // doctor FAILs, naming the seat, the time and the error.
    const r = checkJournals(w);
    assert.strictEqual(r.status, "FAIL", `doctor FAILs on a journal write failure (got ${r.status}: ${r.detail})`);
    assert.match(r.detail, /zoo/, "the seat is named");
    assert.match(r.detail, new RegExp(failures[0].ts.slice(0, 10)), "the time is named");
    assert.match(r.detail, new RegExp(failures[0].error.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the error is named");
  });

  it("a healthy journal still checks OK; the failure record is not the journal", () => {
    const w = ws();
    appendJournal(w, "bob", { kind: "goal", task: "t", text: "g", source: "bridge" });
    const r = checkJournals(w);
    assert.strictEqual(r.status, "OK", `no failure recorded → OK (got ${r.status}: ${r.detail})`);
    assert.match(r.detail, /chain ok/);
  });

  it("a second failing append adds a second record (both named by doctor)", () => {
    const w = ws();
    const file = journalFile(w, "zoo");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    fs.chmodSync(file, 0o444);
    appendJournal(w, "zoo", { kind: "step", task: "t", text: "one", source: "agent" });
    appendJournal(w, "zoo", { kind: "step", task: "t", text: "two", source: "agent" });
    fs.chmodSync(file, 0o644);
    const failures = fs.readFileSync(journalWriteFailuresFile(w), "utf8").trim().split("\n").map((l: string) => JSON.parse(l));
    assert.strictEqual(failures.length, 2, "both failures recorded");
    const r = checkJournals(w);
    assert.strictEqual(r.status, "FAIL");
    assert.match(r.detail, /2 journal write failure/);
  });
});
