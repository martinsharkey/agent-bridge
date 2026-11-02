// v0.7.0 stage 1, Task 2 (#31): the bridge writes journal entries for its own
// events, the `note` MCP tool lets agents add intent entries, and the shared
// tool list carries the new tools.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mb = await import(pathToFileURL(path.join(root, "server", "src", "mailbox.ts")).href);
const journal = await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href);
const { readJournal, toolNote } = journal as any;
const hosts = await import(pathToFileURL(path.join(root, "server", "src", "hosts.ts")).href);

const ws = () => {
  const w = mkdtemp("ab-jw-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
};

describe("journal writers: the bridge, and the note tool's registration (Task 2)", () => {
  it("sendMessage writes a goal (task = message id, first 500 chars); replyTo writes done", () => {
    const w = ws();
    const long = "y".repeat(800);
    const sent = mb.sendMessage(w, "claude", "zoo", long);
    let entries = readJournal(w, "zoo").entries;
    const goal = entries.find((e: any) => e.kind === "goal");
    assert.ok(goal, "a goal entry exists for the receiving seat");
    assert.strictEqual(goal.task, sent.id, "task is the message id");
    assert.ok(goal.text.length <= 500, `goal text capped at 500 chars (got ${goal.text.length})`);
    assert.ok(goal.text.startsWith("y"), "goal text is the request body");
    assert.strictEqual(goal.source, "bridge");
    mb.replyTo(w, "zoo", sent.id, "the answer");
    entries = readJournal(w, "zoo").entries;
    const done = entries.find((e: any) => e.kind === "done" && e.task === sent.id);
    assert.ok(done, "a done entry exists for the reply");
    assert.strictEqual(done.source, "bridge");
  });

  it("cancelRequest writes abandoned for the cancelled task", () => {
    const w = ws();
    const sent = mb.sendMessage(w, "claude", "zoo", "please do things");
    mb.cancelRequest(w, "claude", sent.id, "stop");
    const entries = readJournal(w, "zoo").entries;
    const abandoned = entries.find((e: any) => e.kind === "abandoned" && e.task === sent.id);
    assert.ok(abandoned, "an abandoned entry exists");
    assert.strictEqual(abandoned.source, "bridge");
  });

  it("note appears in the journal with source agent; kind decision/promise/step/blocked; no task attaches to the latest open goal", async () => {
    const w = ws();
    const sent = mb.sendMessage(w, "claude", "zoo", "the request");
    // The MCP `note` tool's core is the same pure function (journal.ts's
    // toolNote), which index.ts registers directly.
    const note = toolNote;
    assert.strictEqual(typeof note, "function", "toolNote is exported from journal.ts");
    const r = note(w, "zoo", { kind: "decision", text: "using the shared chain" });
    assert.ok(r.seq > 0, "note returns the entry's seq");
    let entries = readJournal(w, "zoo").entries;
    const e = entries.find((x: any) => x.source === "agent" && x.kind === "decision");
    assert.ok(e, "an agent-sourced decision entry exists");
    assert.strictEqual(e.task, sent.id, "no task given: attaches to the seat's most recent open goal");
    const r2 = note(w, "zoo", { kind: "promise", text: "will report back", task: "other-task" });
    entries = readJournal(w, "zoo").entries;
    assert.ok(entries.some((x: any) => x.source === "agent" && x.kind === "promise" && x.task === "other-task"), "explicit task honoured");
    assert.ok(r2.seq > r.seq, "seq advances");
  });

  it("the shared tool list carries note and resume (each tool joins when registered)", () => {
    const tools = hosts.toolsList();
    assert.ok(tools.includes("note"), "toolsList includes note (Task 2)");
    assert.ok(tools.includes("resume"), "toolsList includes resume (Task 5)");
    // recall joins in stage 2, when it is registered behind the owner's gate:
    // the end-to-end test deep-equals the server's tools against this list.
    assert.ok(!tools.includes("recall"), "recall not listed before its stage-2 registration");
  });

  it("the server reports its version from server/package.json, not a literal", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8"));
    // index.ts (side-effectful: connects stdio) is read as text: the version
    // literal "0.5.0" is gone and package.json is read at startup.
    const src = fs.readFileSync(path.join(root, "server", "src", "index.ts"), "utf8");
    assert.ok(!src.includes('"0.5.0"'), "no version literal in index.ts");
    assert.ok(src.includes("package.json"), "the version is read from package.json");
    assert.ok(typeof pkg.version === "string" && pkg.version.length > 0, `server/package.json has a version (${pkg.version})`);
  });
});
