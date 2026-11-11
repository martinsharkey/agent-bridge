// v0.7.0 Task 13 (#31): the extension is a thin shim that loads a
// hot-swappable doorbell.js from the release folder. A swap must not drop an
// in-flight request, duplicate a host event, or lose an approval or
// delegation wait — and the old doorbell must remove every listener it added
// on the host API (Zoo's API object extends Node's EventEmitter, so
// removeListener exists: corpora/vendor/zoo-code/observed/
// extension-api-3.91.md O1; see also the Tier B note
// listener-removal-3.91.md).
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
const doorbellPath = path.join(root, "extension", "doorbell.js");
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
  historyTs: Record<string, number> = {};
  configs: any[] = [];
  primaryPresses = 0;
  secondaryPresses = 0;
  cancelCalls: string[] = [];
  setConfigurationCalls = 0;
  async setConfiguration() { this.setConfigurationCalls++; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  async cancelCurrentTask() { this.cancelCalls.push(this.stack[0]); }
  async startNewTask({ text, configuration }: { text: string; configuration?: any }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.configs.push(configuration ?? {});
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: this.historyTs[id] ?? Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-shim-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const commands: Record<string, () => any> = {};
  const infos: string[] = [];
  const lines: string[] = [];
  const fakeVscode = {
    window: {
      createOutputChannel: () => ({ appendLine: (l: string) => { lines.push(l); } }),
      showInformationMessage: (m: string) => { infos.push(m); },
      showWarningMessage: (m: string) => { infos.push(m); },
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; } },
  };
  return { ws, zoo, fakeVscode, commands, infos, lines };
}

describe("v0.7.0 Task 13: shim + hot-swappable doorbell", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first (copies mailbox.mjs into extension/)");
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
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const replyTo = (mb: any, ws: string, id: string) => mb.transcript(ws, 200).find((m: any) => m.replyTo === id);
  const repliesTo = (mb: any, ws: string, id: string) => mb.transcript(ws, 200).filter((m: any) => m.replyTo === id);
  const inflight = (ws: string) => path.join(ws, ".agent-bridge", "inflight-zoo.json");
  /** Swap the doorbell (same release folder): stop, fresh module, start(handover). */
  const swap = (ext: any) => ext._swapDoorbell();

  it("doorbell.js exists beside the shim and exports start/stop", () => {
    assert.ok(fs.existsSync(doorbellPath), "extension/doorbell.js exists (Task 13)");
    // The doorbell requires "vscode" at load: give it the minimal fake.
    current = { fakeVscode: { window: {}, workspace: {}, extensions: { all: [] }, commands: {}, env: {} } };
    const mod = require(doorbellPath);
    assert.strictEqual(typeof mod.start, "function", "start(ctx) exported");
    assert.strictEqual(typeof mod.stop, "function", "stop() exported, returning the handover");
    assert.strictEqual(typeof mod._notifyOwner, "function", "the #55 notification hooks still export");
    assert.strictEqual(typeof mod._classifyUpdateBroadcast, "function", "the broadcast classifier still exports");
  });

  it("the shim loads doorbell.js from the release folder and says so", async () => {
    const s = await start();
    try {
      assert.ok(s.lines.some((l: string) => /doorbell loaded from .+doorbell\.js/.test(l) || /doorbell loaded from/.test(l)), `the shim logs where the doorbell was loaded from:\n${s.lines.join("\n")}`);
    } finally { s.ext.deactivate(); }
  });

  it("a swap during a running fake host task produces exactly one correct reply", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = s.mb.sendMessage(s.ws, "claude", "zoo", "survive a doorbell swap");
      await until(() => s.zoo.tasks.length === 1);
      await until(() => fs.existsSync(inflight(s.ws)));
      // The swap: stop() hands the in-flight request over, the new doorbell
      // re-attaches it, and the host task is never touched.
      await swap(s.ext);
      s.zoo.say("task-1", "completion_result", "result after swap");
      s.zoo.ask("task-1", "completion_result");
      await until(() => !!replyTo(s.mb, s.ws, req.id));
      await sleep(300);
      const replies = repliesTo(s.mb, s.ws, req.id);
      assert.strictEqual(replies.length, 1, `exactly one reply after the swap, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "result after swap");
      assert.ok(!fs.existsSync(inflight(s.ws)), "inflight file removed after the reply");
    } finally { s.ext.deactivate(); }
  });

  it("after 10 swaps, each host event is handled once (no duplicate listeners)", { timeout: 30000 }, async () => {
    const s = await start();
    try {
      // One live doorbell = exactly this many listeners per event. Ten swaps
      // later the counts must be identical: stop() removed every listener the
      // old doorbell added (the plan's "effective handlers" count).
      const base: Record<string, number> = {};
      for (const ev of ["message", "taskActive", "taskIdle", "taskInteractive", "taskCompleted", "taskAborted", "taskDelegated"]) {
        base[ev] = s.zoo.listenerCount(ev);
      }
      assert.ok(base.message > 0, "the doorbell listens to host events at all");
      for (let i = 0; i < 10; i++) await swap(s.ext);
      for (const ev of Object.keys(base)) {
        assert.strictEqual(s.zoo.listenerCount(ev), base[ev], `after 10 swaps, ${ev} has exactly one doorbell's listeners`);
      }
      // And the work still flows exactly once: one task, one reply.
      const req = s.mb.sendMessage(s.ws, "claude", "zoo", "work after ten swaps");
      await until(() => s.zoo.tasks.length === 1);
      await sleep(1200);
      assert.strictEqual(s.zoo.tasks.length, 1, "the request became exactly one host task");
      s.zoo.say("task-1", "completion_result", "once only");
      s.zoo.ask("task-1", "completion_result");
      await until(() => !!replyTo(s.mb, s.ws, req.id));
      await sleep(300);
      assert.strictEqual(repliesTo(s.mb, s.ws, req.id).length, 1, "exactly one reply");
    } finally { s.ext.deactivate(); }
  });

  it("an approval wait survives a swap: a recorded decision is pressed once", { timeout: 30000 }, async () => {
    const s = await start();
    try {
      const req = s.mb.sendMessage(s.ws, "claude", "zoo", "needs an approval");
      await until(() => s.zoo.tasks.length === 1);
      await until(() => fs.existsSync(inflight(s.ws)));
      // The host asks for an approval; the pending approval is recorded.
      s.zoo.ask("task-1", "command", "npm run build");
      await until(() => fs.existsSync(path.join(s.ws, ".agent-bridge", "approval-zoo.json")));
      await swap(s.ext);
      // The decision arrives after the swap: the new doorbell must still hold
      // the pending approval and press the button exactly once.
      const hash = s.mb.approvalHash("command", "npm run build");
      fs.writeFileSync(path.join(s.ws, ".agent-bridge", "decision-zoo.json"), JSON.stringify({ requestId: req.id, decision: "approve", hash, by: "claude" }));
      await until(() => s.zoo.primaryPresses === 1, 10000);
      // #178: a press is only a claim — the approval-decided note waits for a
      // settle. The pressed command's output (a newer message with a ts
      // strictly newer than the ask's) settles it.
      s.zoo.emit("message", { taskId: "task-1", message: { type: "say", say: "command_output", text: "…output of npm run build…", ts: Date.now() + 5 } });
      await until(() => s.mb.transcript(s.ws, 50).some((m: any) => m.subject === "approval-decided"), 10000);
      await sleep(300);
      assert.strictEqual(s.zoo.primaryPresses, 1, "approve pressed exactly once");
      assert.strictEqual(s.zoo.secondaryPresses, 0, "reject never pressed");
      const decided = s.mb.transcript(s.ws, 50).filter((m: any) => m.subject === "approval-decided");
      assert.strictEqual(decided.length, 1, "the requester is told the decision was applied (press confirmed)");
      assert.match(decided[0].body, /press confirmed/, "the note says the press was confirmed");
    } finally { s.ext.deactivate(); }
  });

  it("a delegation wait survives a swap: the parent's completion replies once", { timeout: 30000 }, async () => {
    const s = await start();
    try {
      const req = s.mb.sendMessage(s.ws, "claude", "zoo", "delegating work");
      await until(() => s.zoo.tasks.length === 1);
      await until(() => fs.existsSync(inflight(s.ws)));
      // The task delegates to a child (#27): the stack top becomes the child.
      s.zoo.emit("taskDelegated", "task-1", "task-2");
      s.zoo.stack = ["task-2"];
      await until(() => {
        try { return Boolean(JSON.parse(fs.readFileSync(inflight(s.ws), "utf8")).childTaskId); } catch { return false; }
      });
      await swap(s.ext);
      // The child completes and the parent resumes; only the PARENT's
      // completion_result finishes the request (#27).
      s.zoo.emit("taskDelegationCompleted", "task-1", "task-2");
      s.zoo.stack = ["task-1"];
      s.zoo.say("task-1", "completion_result", "delegated result");
      s.zoo.ask("task-1", "completion_result");
      await until(() => !!replyTo(s.mb, s.ws, req.id));
      await sleep(300);
      const replies = repliesTo(s.mb, s.ws, req.id);
      assert.strictEqual(replies.length, 1, `exactly one reply after the delegated swap, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "delegated result");
      assert.ok(!/ABORTED/.test(replies[0].body), "the delegation was not mistaken for a cancel");
    } finally { s.ext.deactivate(); }
  });
});
