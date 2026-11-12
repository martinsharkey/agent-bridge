// v0.6.9 Part 2 (brief v069-stage1-gaps): an end-to-end handover-resume test.
// One seat: starts a task; writes `note`s and steps; its window reloads
// (simulated with the fake host); auto-resume restores the goal, the notes
// and the last step; and `resume` returns them in order with the chain
// verified. Same fake-Zoo harness as test/auto-resume.test.ts (Task 6), which
// covers the restart mechanics alone — this adds the agent's own notes and
// the resume tool's view over the whole journal.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const journalSrc = path.join(root, "server", "src", "journal.ts");
const resumeSrc = path.join(root, "server", "src", "resume.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
  async startNewTask({ text }: { text: string }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  cancelCurrentTask() { this.stack = []; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
}

function makeFakeVscode(ws: string, zoo: FakeZoo) {
  return {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
}

function setup() {
  const ws = mkdtemp("ab-v069-hr-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  return { ws, zoo, fakeVscode: makeFakeVscode(ws, zoo) };
}

describe("v0.6.9 Part 2: end-to-end handover-resume (one seat, reload, resume)", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return current.fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => {
    Module._load = origLoad;
    if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
  });

  async function start(reuseWs?: string) {
    // The reload keeps the WORKSPACE (mailbox, journal, inflight) but the
    // fake host starts fresh — the same state a real reload produces.
    if (reuseWs) {
      const zoo = new FakeZoo();
      current = { ws: reuseWs, zoo, fakeVscode: makeFakeVscode(reuseWs, zoo) };
    } else {
      current = setup();
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  it("goal + notes + steps survive a reload: auto-resume restores them, and resume returns them in order with the chain verified", { timeout: 30000 }, async () => {
    // --- First life: the seat starts the task and journals intent. ---
    const first = await start();
    const { ws, zoo, mb } = first;
    const req = mb.sendMessage(ws, "claude", "zoo", "harden the updater");
    await until(() => zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
    await sleep(1200); // the goal and the start step are journalled
    // The seat's own notes, through the note tool's own core (toolNote).
    const journal = await import(pathToFileURL(journalSrc).href);
    journal.toolNote(ws, "zoo", { kind: "decision", task: req.id, text: "switch the updater to rename-aside" });
    journal.toolNote(ws, "zoo", { kind: "step", task: req.id, text: "run the updater tests on node 20" });
    first.ext.deactivate();
    // The host task is GONE after the reload (not in the stack, never finished).
    zoo.stack = [];
    zoo.tasks = [];

    // --- Second life: the window reloads; auto-resume must restore. ---
    const second = await start(ws);
    try {
      const zoo2 = second.zoo;
      await until(() => zoo2.tasks.length === 1, 12000);
      const text = zoo2.tasks[0];
      // #151 (v0.7.12): the resume is the interruption note, then the request
      // envelope's text — the exact prompt the task started with, intact —
      // then the journal progress (decision notes and steps).
      assert.match(text, /You were interrupted; continue from here\./, "the new task begins with the interruption note");
      assert.match(text, /harden the updater/, "the goal is restored");
      assert.match(text, /switch the updater to rename-aside/, "the decision note is restored");
      assert.match(text, /run the updater tests on node 20/, "the last step is restored");
      const envelope = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "requests", `${req.id}.json`), "utf8"));
      assert.ok(text.includes(envelope.text), "the envelope text is contained in full, byte for byte");
      // One RESUMED note naming the message.
      const resumed = mb.transcript(ws, 50).filter((m: any) => m.subject === "resumed");
      assert.strictEqual(resumed.length, 1, `one RESUMED note (got ${resumed.length})`);
      assert.match(resumed[0].body, new RegExp(`RESUMED ${req.id}`));

      // --- The resume tool's view: goal, notes, last step, in order. ---
      const resume = await import(pathToFileURL(resumeSrc).href);
      const read = resume.readForResume(ws, "zoo");
      const summary = resume.buildResume(read.entries, { task: req.id, seat: "zoo", caller: "zoo" });
      const iGoal = summary.indexOf("harden the updater");
      const iDecision = summary.indexOf("switch the updater to rename-aside");
      const iStep = summary.indexOf("run the updater tests on node 20");
      assert.ok(iGoal >= 0, `the goal appears in resume:\n${summary}`);
      assert.ok(iDecision > iGoal, `the decision note appears after the goal (got ${iGoal}, ${iDecision}):\n${summary}`);
      assert.ok(iStep > iGoal, `the step appears in the summary (got ${iGoal}, ${iStep}):\n${summary}`);
      // ...and the chain verifies over the whole journal.
      const v = journal.verifyJournal(ws, "zoo");
      assert.strictEqual(v.ok, true, `chain verified across the reload (${v.reason ?? ""})`);
      assert.ok(v.entries >= 4, `goal, start step and both notes survived (got ${v.entries} entries)`);
    } finally { second.ext.deactivate(); }
  });
});
