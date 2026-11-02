// v0.7.0 stage 1, Task 4 (#31): the doorbell journals the host task lifecycle.
// Same fake-Zoo harness as test/cancel-doorbell.test.ts.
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
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-dbj-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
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
  return { ws, zoo, fakeVscode };
}

describe("doorbell journaling: the host task lifecycle reaches the journal (Task 4)", () => {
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

  async function start() {
    current = setup();
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const journalFile = (ws: string) => path.join(ws, ".agent-bridge", "journal", "zoo.jsonl");
  const entries = (ws: string) => fs.readFileSync(journalFile(ws), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("started → step; delegated → child goal with parent; waiting → blocked; completed → done", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "do the work");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(journalFile(ws)));
      let es = entries(ws);
      // taskActive journals the start.
      assert.ok(es.some((e) => e.source === "bridge" && e.kind === "step" && e.task === req.id), `a bridge step for the request (kinds: ${es.map((e) => e.kind).join(",")})`);
      // Delegation: the child gets its own goal with parent = the message id.
      zoo.emit("taskDelegated", "task-1", "task-2");
      zoo.stack = ["task-2"];
      await sleep(1500);
      es = entries(ws);
      const childGoal = es.find((e) => e.kind === "goal" && e.parent === req.id);
      assert.ok(childGoal, `a child goal with parent=${req.id}`);
      // Waiting for a human approval → blocked with the kind.
      zoo.ask("task-2", "command", "rm -rf /tmp/x");
      await sleep(1500);
      es = entries(ws);
      assert.ok(es.some((e) => e.kind === "blocked" && e.task === req.id && e.data?.kind === "command"), "blocked with the approval kind");
      // Completion → done (only the parent's completion_result finishes).
      zoo.emit("taskDelegationCompleted", "task-1", "task-2");
      zoo.say("task-1", "completion_result", "the result");
      zoo.ask("task-1", "completion_result", "");
      await sleep(1500);
      es = entries(ws);
      assert.ok(es.some((e) => e.kind === "done" && e.task === req.id), "done for the request");
    } finally { ext.deactivate(); }
  });

  it("aborted without a delegation → abandoned", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "will be aborted");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(journalFile(ws)));
      zoo.emit("taskAborted", "task-1");
      await sleep(6000); // past the 5 s abort grace
      const es = entries(ws);
      assert.ok(es.some((e) => e.kind === "abandoned" && e.task === req.id), "abandoned for the aborted request");
    } finally { ext.deactivate(); }
  });
});
