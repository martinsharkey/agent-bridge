// v0.6.9 Part 5 (brief v069-stage1-gaps): no hard-coded seat name in the
// resume authority check. server/src/resume.ts:122 treated the literal
// caller "agent-bridge" as privileged. Replace it with the bridge's own seat
// identity from one constant, so nothing depends on a fixed name — and test
// that a RENAMED bridge identity still works.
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
const { buildResume, readForResume, BRIDGE_SEAT } = resume as any;

const ws = () => {
  const w = mkdtemp("ab-v069-seat-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("v0.6.9 Part 5: no hard-coded seat name in resume's authority check", () => {
  it("BRIDGE_SEAT is exported from one place and is a plain seat name", () => {
    assert.ok(typeof BRIDGE_SEAT === "string" && BRIDGE_SEAT.length > 0, "the bridge's own seat identity exists as a constant");
  });

  it("a renamed bridge identity still resumes a task (nothing depends on the literal)", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "the goal", source: "bridge" });
    const entries = readForResume(w, "zoo").entries;
    // A task this journal does not know: only the privileged may resume it.
    // The old behaviour privileged the literal "agent-bridge"; the renamed
    // identity "renamed-bridge" must be equally privileged.
    const renamed = buildResume(entries, { task: "unknown", seat: "zoo", caller: "renamed-bridge", bridgeSeat: "renamed-bridge" });
    assert.ok(typeof renamed === "string", "the renamed bridge identity is privileged");
    // And the old literal, when NOT the bridge's seat, is no longer special.
    assert.throws(() => buildResume(entries, { task: "unknown", seat: "zoo", caller: "agent-bridge", bridgeSeat: "renamed-bridge" }), /only the lead or the human seat/, "the literal name alone is not privileged any more");
  });

  it("the caller's own task and the lead/human remain allowed; another seat still refused", () => {
    const w = ws();
    appendJournal(w, "zoo", { kind: "goal", task: "t1", text: "the goal", source: "bridge" });
    const entries = readForResume(w, "zoo").entries;
    assert.doesNotThrow(() => buildResume(entries, { task: "t1", seat: "zoo", caller: "zoo" }), "own seat");
    assert.doesNotThrow(() => buildResume(entries, { task: "unknown", seat: "zoo", caller: "human" }), "human");
    assert.doesNotThrow(() => buildResume(entries, { task: "unknown", seat: "zoo", caller: "bob", lead: "bob" }), "lead");
    assert.throws(() => buildResume(entries, { task: "unknown", seat: "zoo", caller: "stranger" }), /only the lead or the human seat/, "another seat refused");
  });

  it("the source carries no literal privileged caller in the check (grep the diff, not the name)", async () => {
    const src = fs.readFileSync(path.join(root, "server", "src", "resume.ts"), "utf8");
    const line = src.split("\n").find((l) => l.includes("privileged"));
    assert.ok(line, "the privileged line exists");
    assert.ok(!line.includes('"agent-bridge"'), `the literal is gone from the check:\n${line}`);
  });
});
