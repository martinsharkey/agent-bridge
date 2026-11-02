// v0.6.9 Part 3 (brief v069-stage1-gaps): resume prunes superseded and
// blocked entries. Spec §4.4: "Pruned: abandoned steps and anything
// superseded by a later entry on the same goal are left out of the summary
// (kept in the journal)." The brief sharpens it: evidence that a later entry
// superseded, and `blocked` entries already resolved, are left out. They
// stay in the journal.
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
const { appendJournal, readJournal } = journal as any;
const resume = await import(pathToFileURL(path.join(root, "server", "src", "resume.ts")).href);
const { buildResume, readForResume } = resume as any;

const ws = () => {
  const w = mkdtemp("ab-v069-pr-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("v0.6.9 Part 3: resume prunes superseded and resolved-blocked entries", () => {
  it("evidence superseded by a later entry is left out; the later one is kept; both stay in the journal", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "ship the fix", source: "bridge" });
    appendJournal(w, "zoo", { kind: "evidence", task: "t1", text: "suite passes 9 of 10", source: "bridge" });
    appendJournal(w, "zoo", { kind: "evidence", task: "t1", text: "suite passes 10 of 10", source: "bridge" });
    const r = buildResume(readForResume(w, "zoo").entries, {});
    assert.ok(!r.includes("9 of 10"), `the superseded evidence is pruned:\n${r}`);
    assert.match(r, /10 of 10/, "the latest evidence is kept");
    // They stay in the journal.
    const all = readJournal(w, "zoo").entries;
    assert.ok(all.some((e: any) => e.text === "suite passes 9 of 10"), "the superseded evidence is still in the journal");
  });

  it("a blocked entry resolved by later work is left out; an unresolved one is kept; both stay in the journal", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "ship the fix", source: "bridge" });
    appendJournal(w, "zoo", { kind: "blocked", task: "t1", text: "waiting on the staging token", source: "agent", data: { kind: "command" } });
    appendJournal(w, "zoo", { kind: "step", task: "t1", text: "token arrived; resumed the deploy", source: "agent" });
    appendJournal(w, "zoo", { kind: "blocked", task: "t1", text: "waiting on the owner approval", source: "agent", data: { kind: "approval" } });
    const r = buildResume(readForResume(w, "zoo").entries, {});
    assert.ok(!r.includes("staging token"), `the resolved blocked entry is pruned:\n${r}`);
    assert.match(r, /owner approval/, "the unresolved blocked entry is kept");
    assert.match(r, /resumed the deploy/, "the step is kept");
    // They stay in the journal.
    const all = readJournal(w, "zoo").entries;
    assert.ok(all.some((e: any) => e.text === "waiting on the staging token"), "the resolved blocked entry is still in the journal");
  });

  it("a blocked entry with no later work on the goal is kept (nothing resolved it)", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "ship the fix", source: "bridge" });
    appendJournal(w, "zoo", { kind: "blocked", task: "t1", text: "waiting on the owner approval", source: "agent", data: { kind: "approval" } });
    const r = buildResume(readForResume(w, "zoo").entries, {});
    assert.match(r, /owner approval/, "still blocked: the entry is kept");
  });

  it("a superseded decision shows only the later one (same rule as steps and evidence)", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "ship the fix", source: "bridge" });
    appendJournal(w, "zoo", { kind: "decision", task: "t1", text: "use approach A", source: "agent" });
    appendJournal(w, "zoo", { kind: "decision", task: "t1", text: "use approach B instead", source: "agent" });
    const r = buildResume(readForResume(w, "zoo").entries, {});
    assert.ok(!r.includes("approach A\n") && !r.includes("use approach A"), `the superseded decision is pruned:\n${r}`);
    assert.match(r, /approach B/, "the latest decision is kept");
  });
});
