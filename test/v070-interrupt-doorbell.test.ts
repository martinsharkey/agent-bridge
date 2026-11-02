// v0.7.0 (#59 doorbell half + #55 interrupt event): the interrupt instruction
// file stops the running task (including a delegated subtask, and a task the
// owner started), runs the carried instruction next, and the owner sees the
// interrupt. Same fake-Zoo harness as test/v065-doorbell.test.ts.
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
  cancelCalls: string[] = [];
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
  cancelCurrentTask() { this.cancelCalls.push(this.stack[0]); }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-extv70-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "test-ws", lead: "claude" }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: {
      createOutputChannel: () => ({ appendLine: () => {} }),
      showInformationMessage: (m: string, ...items: string[]) => { shown.push({ kind: "info", text: m, actions: items }); return Promise.resolve(undefined); },
      showWarningMessage: (m: string, ...items: string[]) => { shown.push({ kind: "warn", text: m, actions: items }); return Promise.resolve(undefined); },
    },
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

describe("agent-bridge doorbell v0.7.0: #59 interrupt", () => {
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
    shown = [];
    current = setup();
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    if (ext._ownerNotified) ext._ownerNotified.clear();
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  it("an interrupt by the lead stops the running task (even the owner's own) and runs the carried instruction next", { timeout: 30000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "long-running work");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // Another seat's request is already queued behind the running one.
      const queued = mb.sendMessage(ws, "bob", "zoo", "queued behind");
      // The lead interrupts with the one next instruction.
      const r = mb.interruptSeat(ws, "claude", "zoo", "stop the long work", "drop everything and run tests");
      assert.strictEqual(r.applied, true);
      // tick() sees interrupt-zoo.json, cancels the running task, and consumes
      // the instruction ahead of the queued request.
      await until(() => zoo.cancelCalls.length === 1, 10000);
      assert.strictEqual(zoo.cancelCalls[0], "task-1", "the running task was stopped");
      zoo.emit("taskAborted", "task-1");
      await until(() => zoo.tasks.length === 2, 15000);
      assert.match(zoo.tasks[1], /drop everything and run tests/, "the instruction runs next");
      assert.ok(!zoo.tasks[1].includes("queued behind"), "the queued request does not run first");
      await sleep(800);
      assert.strictEqual(zoo.tasks.length, 2, "the interrupted requester gets the INTERRUPTED reply before any queued work");
      // The interrupted requester was told, once, linked to its request.
      const replies = mb.transcript(ws, 100).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1);
      assert.match(replies[0].body, /INTERRUPTED by claude: stop the long work/);
      // #55: the owner was notified once for the interrupt.
      const owner = shown.filter((s) => /interrupted by claude/.test(s.text));
      assert.strictEqual(owner.length, 1, `one owner notification for the interrupt, got ${owner.length}`);
      assert.strictEqual(owner[0].actions.length, 1);
      // The interrupt instruction file is consumed.
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "interrupt-zoo.json")));
    } finally { ext.deactivate(); }
  });

  it("an interrupt stops a delegated subtask through its child task", { timeout: 30000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "delegating work");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      zoo.emit("taskDelegated", "task-1", "task-2");
      zoo.stack = ["task-2"];
      await sleep(1500); // a tick saves childTaskId
      mb.interruptSeat(ws, "claude", "zoo", "stop the delegation");
      await until(() => zoo.cancelCalls.length === 1, 10000);
      assert.strictEqual(zoo.cancelCalls[0], "task-2", "the delegated subtask is stopped, not the parent");
      zoo.emit("taskAborted", "task-2");
      await until(() => mb.transcript(ws, 100).some((m: any) => m.replyTo === req.id), 10000);
      assert.match(mb.transcript(ws, 100).find((m: any) => m.replyTo === req.id).body, /INTERRUPTED by claude/);
    } finally { ext.deactivate(); }
  });

  it("an interrupt from a seat without the role is refused and nothing is stopped", { timeout: 30000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "zoo", "running work");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      assert.throws(() => mb.interruptSeat(ws, "mallory", "zoo", "hijack"), /can interrupt zoo/);
      await sleep(2200);
      assert.strictEqual(zoo.cancelCalls.length, 0, "no task was stopped");
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "interrupt-zoo.json")), "no instruction file was written");
    } finally { ext.deactivate(); }
  });
});
