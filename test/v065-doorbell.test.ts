// v0.6.5 doorbell worktree: #48 (approval alerts carry the exact command or
// question), #59 (cancel reaches a delegated request through its child task),
// #55 (one editor notification per owner-level event, never per tick).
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

// Notifications shown by the fake editor, for #55.
let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-extv65-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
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

describe("agent-bridge doorbell v0.6.5: #48 exact approval text, #59 delegated cancel, #55 owner notifications", () => {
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

  it("#48: an approval alert carries the exact command text, not a truncation", { timeout: 40000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      // A command whose exact text is far beyond the old 600-char truncation.
      const exact = `npm run verify -- --target=stage --token=${"x".repeat(2000)}`;
      const req = mb.sendMessage(ws, "claude", "zoo", "long task");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      zoo.ask("task-1", "command", exact);
      // The doorbell alerts after 20 s of waiting for the approval click.
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "zoo-approval"), 30000);
      const alert = mb.transcript(ws, 50).find((m: any) => m.subject === "zoo-approval");
      assert.ok(alert.body.includes(exact), `the exact command text is in the alert (body ${alert.body.length} chars)`);
      assert.ok(alert.body.length > 2000, "the alert is not truncated at 600 chars");
      // #55: the owner notification for the same approval also carries it.
      const owner = shown.find((s) => /waiting for a human approval/.test(s.text));
      assert.ok(owner, "an approval-pending owner notification was raised");
      assert.ok(owner.text.includes(exact), "the owner notification carries the exact text too");
    } finally { ext.deactivate(); }
  });

  it("#59: cancel during a delegation cancels the subtask and replies CANCELLED once", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "delegating task");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // The task delegates to a child: the stack top becomes the child (#27).
      zoo.emit("taskDelegated", "task-1", "task-2");
      zoo.stack = ["task-2"];
      await sleep(1500); // let a tick save childTaskId into inflight
      const r = mb.cancelRequest(ws, "claude", req.id, "stop the delegation");
      assert.strictEqual(r.cancelled, true);
      // tick() must cancel the CHILD (the stack top during the delegation).
      await until(() => zoo.cancelCalls.length === 1, 10000);
      assert.strictEqual(zoo.cancelCalls[0], "task-2", "cancels the delegated subtask, not the parent");
      zoo.emit("taskAborted", "task-2");
      await sleep(500);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `exactly one CANCELLED reply, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "CANCELLED: stop the delegation");
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")), "inflight cleared");
    } finally { ext.deactivate(); }
  });

  it("#55: one notification per owner-level event kind; repeat ticks raise none", { timeout: 20000 }, async () => {
    const { ext } = await start();
    try {
      const notify = ext._notifyOwner;
      assert.strictEqual(typeof notify, "function", "notifyOwner is exported for tests");
      notify("update-failed", "Agent Bridge: UPDATE FAILED 0.6.5 -> 0.6.6 (tests failed).", "Update now");
      notify("update-failed", "Agent Bridge: UPDATE FAILED 0.6.5 -> 0.6.6 (tests failed).", "Update now");
      notify("update-failed", "Agent Bridge: UPDATE FAILED 0.6.5 -> 0.6.6 (tests failed).", "Update now");
      notify("update-deferred", "Agent Bridge: update deferred; a doorbell task is open.", "Show seat");
      notify("update-waiting", "Agent Bridge: waiting-idle: zoo, bob.", "Open panel");
      notify("seat-stale", "Agent Bridge: seat bob went STALE.", "Show seat");
      notify("task-blocked", "Agent Bridge: seat zoo is blocked: cannot read mailbox.", "Show seat");
      notify("task-interrupted", "Agent Bridge: seat zoo's task was interrupted.", "Show seat");
      notify("approval-pending", "Agent Bridge: Zoo Code (seat zoo) is waiting for a human approval click (command).", "Open panel");
      const warnings = shown.filter((s) => s.kind === "warn");
      const infos = shown.filter((s) => s.kind === "info");
      assert.strictEqual(warnings.length, 4, `update failed/deferred/waiting and seat-stale warn once each, got ${warnings.length}`);
      assert.strictEqual(infos.length, 3, `blocked/interrupted/approval, one info each, got ${infos.length}`);
      // Every notification carries exactly one action.
      for (const s of shown) assert.strictEqual(s.actions.length, 1, `one action for "${s.text.slice(0, 40)}…"`);
      // "another-window-updating" is a normal state: never an owner alert.
      // The broadcast classifier decides; it must return no kind for it.
      const classify = ext._classifyUpdateBroadcast;
      assert.strictEqual(typeof classify, "function", "classifyUpdateBroadcast is exported for tests");
      assert.strictEqual(classify("another-window-updating: another window holds the update lock"), null, "another-window-updating is not an alert");
      assert.strictEqual(classify("UPDATE FAILED 0.6.5 -> 0.6.6: staged tests failed"), "update-failed");
      assert.strictEqual(classify("UPDATE DEFERRED 0.6.6: a doorbell task is open"), "update-deferred");
      assert.strictEqual(classify("waiting-idle: zoo, bob"), "update-waiting");
      const normals = shown.filter((s) => /another window/i.test(s.text));
      assert.strictEqual(normals.length, 0, "another-window-updating raises no notification");
    } finally { ext.deactivate(); }
  });
});
