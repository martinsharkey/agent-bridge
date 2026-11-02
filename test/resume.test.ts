// v0.7.0 stage 1, Task 5 (#31): the resume summary. Sections in order:
// "Open goals", "Evidence", "Blocked on"; ≤ ~2,000 tokens (chars ÷ 4, so
// ≤ 8,000 chars); pruning drops abandoned subtrees and superseded entries;
// another seat's task is lead/human-only; the offset index makes a 50,000-
// entry journal resume in under 1 s.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const journal = await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href);
const { appendJournal } = journal as any;
const resume = await import(pathToFileURL(path.join(root, "server", "src", "resume.ts")).href);
const { buildResume, readForResume } = resume as any;

const ws = () => {
  const w = mkdtemp("ab-res-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("resume: the summary a seat reads to continue (Task 5)", () => {
  it("empty or torn journal: a valid 'no open work' summary", () => {
    const w = ws();
    const r = buildResume([], {});
    assert.ok(r.length > 0, "a summary, not an error");
    assert.match(r, /no open work/i, "says there is no open work");
    // A torn last line does not break the resume either.
    const w2 = ws();
    appendJournal(w2, "zoo", { kind: "goal", task: "t1", text: "g", source: "bridge" });
    fs.appendFileSync(path.join(w2, ".agent-bridge", "journal", "zoo.jsonl"), `{"seq":2,"broken`);
    const read = readForResume(w2, "zoo");
    const r2 = buildResume(read.entries, {});
    assert.ok(typeof r2 === "string", "torn line tolerated");
  });

  it("sections in order: Open goals, Evidence, Blocked on; next step from the last agent note", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "fix the login bug", source: "bridge" });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "wrote the failing test", source: "bridge" });
    appendJournal(w, "zoo", { kind: "evidence", task: "t1", text: "test fails with ERR_LOGIN", source: "agent" });
    appendJournal(w, "zoo", { kind: "decision", task: "t1", text: "use the shared validator", source: "agent" });
    appendJournal(w, "zoo", { kind: "blocked", task: "t1", text: "waiting on the staging token", source: "agent", data: { kind: "command" } });
    const read = readForResume(w, "zoo");
    const r = buildResume(read.entries, {});
    const iGoals = r.indexOf("Open goals");
    const iEvidence = r.indexOf("Evidence");
    const iBlocked = r.indexOf("Blocked on");
    assert.ok(iGoals >= 0 && iEvidence > iGoals && iBlocked > iEvidence, `sections in order (got ${iGoals}, ${iEvidence}, ${iBlocked}):\n${r}`);
    assert.match(r, /fix the login bug/, "the goal text appears");
    assert.match(r, /use the shared validator/, "the decision appears (next step from the last agent note)");
    assert.match(r, /staging token/, "the blocked reason appears");
    assert.ok(r.length <= 8000, `≤ 8,000 chars (~2,000 tokens); got ${r.length}`);
  });

  it("pruning: an abandoned goal and its children drop out; a superseded step is replaced", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "keep this goal", source: "bridge" });
    appendJournal(w, "zoo", { kind: "goal", task: "t2", text: "abandon me", source: "bridge" });
    appendJournal(w, "zoo", { kind: "step", task: "t2", text: "child step of the abandoned goal", source: "agent" });
    appendJournal(w, "zoo", { kind: "abandoned", task: "t2", text: "superseded by t1", source: "bridge" });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "first attempt at the step", source: "agent" });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "second attempt at the step", source: "agent" });
    const read = readForResume(w, "zoo");
    const r = buildResume(read.entries, {});
    assert.ok(!r.includes("abandon me"), "the abandoned goal is pruned");
    assert.ok(!r.includes("child step of the abandoned goal"), "its children too");
    assert.ok(!r.includes("first attempt"), "the superseded step is dropped");
    assert.match(r, /second attempt/, "the latest step kept");
  });

  it("another seat's task is refused unless the caller is the policy lead or the human seat", async () => {
    const mb = await import(pathToFileURL(path.join(root, "server", "src", "mailbox.ts")).href);
    const w = ws();
    fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "bob" }));
    mb.sendMessage(w, "claude", "zoo", "the task");
    const read = readForResume(w, "zoo");
    // Non-lead, non-human, and the task is not this journal's: refused.
    assert.throws(() => buildResume(read.entries, { task: "other", seat: "zoo", caller: "someone" }), /lead|human/i, "refused for a non-lead caller on another seat's task");
    // The lead (named by the tool, which reads policy) may.
    const r = buildResume(read.entries, { task: "t1", seat: "zoo", caller: "bob", lead: "bob" });
    assert.ok(typeof r === "string");
    // The seat's own task is always fine.
    const own = buildResume(read.entries, { task: "t1", seat: "zoo", caller: "zoo" });
    assert.ok(typeof own === "string");
  });

  it("a 50,000-entry journal resumes in under 1 s (offset index)", { timeout: 30000 }, async () => {
    const w = ws();
    const file = path.join(w, ".agent-bridge", "journal", "zoo.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Write 50,000 entries in one stream (faster than 50,000 locked appends):
    // valid chain entries built with the same hashing the journal uses.
    const { entryHash } = await import(pathToFileURL(path.join(root, "server", "src", "chain.ts")).href);
    let prev = "0".repeat(64);
    const fd = fs.openSync(file, "w");
    try {
      for (let i = 1; i <= 50_000; i++) {
        const base = { seq: i, ts: new Date().toISOString(), prev, seat: "zoo", kind: "step", task: "t" + (i % 100), text: `step ${i}`, source: "agent" };
        const hash = entryHash(base);
        fs.writeSync(fd, JSON.stringify({ ...base, hash }) + "\n");
        prev = hash;
      }
    } finally {
      fs.closeSync(fd);
    }
    const t0 = Date.now();
    const read = readForResume(w, "zoo");
    const r = buildResume(read.entries, {});
    const ms = Date.now() - t0;
    assert.ok(read.entries.length === 50_000, `all entries read (got ${read.entries.length})`);
    assert.ok(ms < 1000, `50k entries resume in <1 s (took ${ms} ms)`);
    assert.ok(r.length <= 8000, "the summary still fits the budget");
  });
});
