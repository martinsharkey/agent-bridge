// F4 (issue #25) + #27: doorbell behaviour — cancel of an in-flight task, and
// delegation (new_task) must not be reported as ABORTED. Same fake-Zoo harness
// as test/extension.test.ts.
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
  // Observed API (zoo-api-observed): cancels the current task.
  cancelCurrentTask() { this.cancelCalls.push(this.stack[0]); }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-extc-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  return { ws, zoo, fakeVscode };
}

describe("agent-bridge doorbell: cancel and delegation", () => {
  let origLoad: any;
  let current: any;
  // The updater keeps its state next to its home: never the real one in a test.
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

  it("cancel of an in-flight request calls cancelCurrentTask once and sends exactly one CANCELLED reply", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "long task");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      const r = mb.cancelRequest(ws, "claude", req.id, "stop now");
      assert.strictEqual(r.cancelled, true);
      // tick() (1 s poll) sees the cancel, checks the task, and cancels it.
      await until(() => zoo.cancelCalls.length === 1, 10000);
      assert.strictEqual(zoo.cancelCalls[0], "task-1", "cancels the persisted task");
      // Zoo then emits taskAborted (the real host does); no second reply.
      zoo.emit("taskAborted", "task-1");
      await sleep(500);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `exactly one reply, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "CANCELLED: stop now");
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")), "inflight cleared");
    } finally { ext.deactivate(); }
  });

  it("in-flight cancel when Zoo's current task differs: not applied, requester told", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "task a");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // Martin started his own task in the panel; the bridge's task is not current.
      zoo.stack = ["someone-elses-task"];
      const r = mb.cancelRequest(ws, "claude", req.id, "stop");
      assert.strictEqual(r.cancelled, true);
      await sleep(2500);
      assert.strictEqual(zoo.cancelCalls.length, 0, "never cancels a task that is not the persisted one");
      const notApplied = mb.transcript(ws, 50).find((m: any) => m.subject === "cancel-not-applied");
      assert.ok(notApplied, "a CANCEL NOT APPLIED note is sent");
      assert.match(notApplied.body, /current task is not this request/);
      assert.strictEqual(notApplied.to, "claude");
    } finally { ext.deactivate(); }
  });

  it("after a cancel, restoreInflight does not re-attach or replay the request", { timeout: 20000 }, async () => {
    const s1 = await start();
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "to be cancelled");
    await until(() => s1.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")));
    s1.mb.cancelRequest(s1.ws, "claude", req.id, "stop");
    // The doorbell clears the inflight file on cancel; simulate a reload before
    // the next tick by hand: write the file back as if we crashed first.
    const inflight = path.join(s1.ws, ".agent-bridge", "inflight-zoo.json");
    await until(() => !fs.existsSync(inflight), 10000); // doorbell cleared it
    // A stale inflight file pointing at a cancelled message must be dropped.
    fs.writeFileSync(inflight, JSON.stringify({ msgId: req.id, from: "claude", taskId: "task-1", startedAt: Date.now() }));
    s1.zoo.stack = ["task-1"];
    // Stop the first extension instance (its 1 s tick interval) before reload,
    // so no handle from it outlives the test.
    s1.ext.deactivate();
    current = { ws: s1.ws, zoo: s1.zoo, fakeVscode: s1.fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext2 = require(extPath);
    const subs: any[] = [];
    await ext2.activate({ subscriptions: subs });
    const mb2 = await import(pathToFileURL(mailboxPath).href);
    try {
      await sleep(1500);
      assert.ok(!fs.existsSync(inflight), "stale inflight for a cancelled message is dropped");
      // The cancelled task completing must NOT produce a reply.
      s1.zoo.say("task-1", "completion_result", "late result");
      s1.zoo.ask("task-1", "completion_result");
      await sleep(500);
      // #41: the CANCELLED reply is bridge-generated, so it is signed by the
      // bridge seat (never as zoo), with generatedBy recorded.
      const bridgeSeat = (mb2 as any).BRIDGE_SEAT ?? "agent-bridge";
      const replies = mb2.transcript(s1.ws, 50).filter((m: any) => m.replyTo === req.id && m.from === bridgeSeat);
      assert.strictEqual(replies.length, 1, `only the CANCELLED reply exists, got ${replies.length}`);
      assert.strictEqual(replies[0].generatedBy, bridgeSeat, "the reply says who generated it");
      assert.match(replies[0].body, /CANCELLED/);
    } finally { ext2.deactivate(); }
  });

  // --- issue #27: delegation -------------------------------------------------

  it("delegation is not an abort: child completes, parent resumes, one reply with the parent's result", { timeout: 30000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "delegate some work");
      await until(() => zoo.tasks.length === 1);
      // Observed order (delegation-events-3.91 D1): the parent is aborted by
      // removeClineFromStack BEFORE taskDelegated is emitted at the end.
      zoo.emit("taskAborted", "task-1");
      zoo.emit("taskDelegated", "task-1", "task-2");
      // One progress note to the requester.
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "progress"));
      const note = mb.transcript(ws, 50).find((m: any) => m.subject === "progress");
      assert.match(note.body, /delegated your request .* to subtask task-2/);
      assert.strictEqual(note.to, "claude");
      // Child runs and completes; the parent is resumed with the same id.
      zoo.emit("taskActive", "task-2");
      zoo.emit("taskDelegationCompleted", "task-1", "task-2", "child summary");
      zoo.emit("taskActive", "task-1"); // resumeAfterDelegation re-emits taskActive for the parent
      zoo.emit("taskDelegationResumed", "task-1", "task-2");
      await sleep(300);
      assert.strictEqual(mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id).length, 0, "no reply before the parent's completion_result");
      // The parent finishes with the real result.
      zoo.say("task-1", "completion_result", "the real parent result");
      zoo.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `exactly one reply, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "the real parent result");
      assert.ok(!replies[0].body.includes("ABORTED"), "the delegation was not reported as ABORTED");
    } finally { ext.deactivate(); }
  });

  it("taskDelegated arriving FIRST (other order) is also handled", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "delegate again");
      await until(() => zoo.tasks.length === 1);
      zoo.emit("taskDelegated", "task-1", "task-2");
      zoo.emit("taskAborted", "task-1"); // late abort of the disposed parent
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "progress"));
      zoo.emit("taskDelegationCompleted", "task-1", "task-2", "s");
      zoo.emit("taskDelegationResumed", "task-1", "task-2");
      zoo.say("task-1", "completion_result", "result 2");
      zoo.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1);
      assert.strictEqual(replies[0].body, "result 2");
    } finally { ext.deactivate(); }
  });

  it("a real abort with no delegation still replies ABORTED", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "will be aborted");
      await until(() => zoo.tasks.length === 1);
      zoo.emit("taskAborted", "task-1");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const reply = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(reply.body, /^ABORTED/);
    } finally { ext.deactivate(); }
  });

  it("an approval wait on the delegated child still notifies the requester", { timeout: 40000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "child needs approval");
      await until(() => zoo.tasks.length === 1);
      zoo.emit("taskAborted", "task-1");
      zoo.emit("taskDelegated", "task-1", "task-2");
      // The child becomes interactive waiting for an approval.
      zoo.ask("task-2", "use_mcp_server", '{"toolName":"export_evidence_pack"}');
      zoo.emit("taskInteractive", "task-2");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "zoo-approval"), 30000);
      const alert = mb.transcript(ws, 50).filter((m: any) => m.subject === "zoo-approval");
      assert.strictEqual(alert.length, 1);
      assert.strictEqual(alert[0].to, "claude");
      assert.match(alert[0].body, /use_mcp_server/);
    } finally { ext.deactivate(); }
  });

  it("restoreInflight keeps waiting for a delegated request (parent id persisted)", { timeout: 20000 }, async () => {
    const s1 = await start();
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "survive delegation reload");
    await until(() => s1.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")));
    s1.zoo.emit("taskAborted", "task-1");
    s1.zoo.emit("taskDelegated", "task-1", "task-2");
    await until(() => JSON.parse(fs.readFileSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json"), "utf8")).childTaskId === "task-2");
    // Reload: stack shows the child running.
    s1.zoo.stack = ["task-2"];
    s1.ext.deactivate();
    current = { ws: s1.ws, zoo: s1.zoo, fakeVscode: s1.fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext2 = require(extPath);
    const subs: any[] = [];
    await ext2.activate({ subscriptions: subs });
    const mb2 = await import(pathToFileURL(mailboxPath).href);
    try {
      // Child finishes, parent resumes and completes: exactly one reply.
      s1.zoo.emit("taskDelegationCompleted", "task-1", "task-2", "s");
      s1.zoo.emit("taskActive", "task-1");
      s1.zoo.emit("taskDelegationResumed", "task-1", "task-2");
      s1.zoo.say("task-1", "completion_result", "post-reload parent result");
      s1.zoo.ask("task-1", "completion_result");
      await until(() => mb2.transcript(s1.ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = mb2.transcript(s1.ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1);
      assert.strictEqual(replies[0].body, "post-reload parent result");
    } finally { ext2.deactivate(); }
  });
});
