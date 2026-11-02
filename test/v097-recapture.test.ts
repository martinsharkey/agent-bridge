// Issue #97: the doorbell misses Zoo's approval ask — the "not captured"
// alert fires and decide answers NOT APPLIED. Two recorded live patterns
// (2026-11-01): after one decide-approve the NEXT ask goes unrecorded, and
// sometimes the first ask of a task does too; the ask IS present in Zoo's own
// task log as the last ui message. Fixes under test:
//   1. while a tracked task waits with no pendingApproval, the doorbell
//      re-reads the task's ui messages through the host API
//      (getTaskUiMessages / getTaskMessages, feature-detected) and records an
//      approval-kind ask as the last message — the alert then carries the
//      approvalHash and decide applies;
//   2. an approval-kind ask is recorded even while its text is still
//      streaming (partial: true) — the old code ignored partials entirely;
//   3. after a decide press, late partial output of the PRESSED command no
//      longer clears an ask recorded after that press (the press race).
// A non-approval ask (followup) in the ui log records nothing.
// Fake-host harness following test/v066-approve.test.ts.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 10000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
  primaryPresses = 0;
  secondaryPresses = 0;
  /** The task's ui message log — what getTaskUiMessages reads. */
  uiLog: Array<{ taskId: string; message: any }> = [];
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
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  // The ui-message reader the doorbell probes for (#97). Returns only the
  // tracked task's messages, like the host's own per-task storage.
  async getTaskUiMessages(taskId: string) { return this.uiLog.filter((e) => e.taskId === taskId).map((e) => e.message); }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, partial = false) { this.emit("message", { taskId, message: { type: "say", say, text, partial } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
  /** An ask that reaches ONLY the task's ui log — no message event. The recorded live failure (#97). */
  uiAsk(taskId: string, ask: string, text = "") { this.uiLog.push({ taskId, message: { type: "ask", ask, text } }); }
  /** A say that reaches ONLY the task's ui log. */
  uiSay(taskId: string, say: string, text: string) { this.uiLog.push({ taskId, message: { type: "say", say, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-v097-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: {
      createOutputChannel: () => ({ appendLine: () => {} }),
      showInformationMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("agent-bridge v0.7.7 #97: recapture a missed approval ask", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "500"; // short grace for tests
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
    if (savedGrace === undefined) delete process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS; else process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = savedGrace;
  });

  async function start(policy?: object) {
    current = setup();
    if (policy) {
      fs.mkdirSync(path.join(current.ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    if (ext._ownerNotified) ext._ownerNotified.clear();
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  async function arrive(h: { ws: string; zoo: FakeZoo; mb: any }, body = "a task") {
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", body);
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    return req;
  }

  const alerts = (h: any) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === "zoo-approval" && m.to === "claude");
  const approvalFile = (h: any) => path.join(h.ws, ".agent-bridge", "approval-zoo.json");

  it("an ask present only in the ui log (no message event) is recaptured: the alert carries the hash and decide approves it", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      // The task waits on an ask whose message event never reached the
      // doorbell — it is only in the task's own ui log. taskInteractive is
      // what the host emits when it starts waiting.
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.uiAsk("task-1", "command", "npm test");
      // until() resolves to undefined when the condition is met, so the alert
      // must be read AFTER the await — `await until(...) && find(...)` would
      // short-circuit on undefined and hand the assert an undefined alert even
      // though the message is present.
      await until(() => alerts(h).some((m: any) => m.approvalHash), 15000);
      const alert = alerts(h).find((m: any) => m.approvalHash);
      assert.strictEqual(alert.approvalHash, sha256("command:npm test"), "the alert carries the sha256 of the recaptured kind:detail");
      assert.match(alert.body, /npm test/, "the alert names the recaptured prompt");
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.text, "command:npm test");
      assert.strictEqual(rec.requestId, req.id);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, `the decision applies: ${JSON.stringify(r)}`);
      await until(() => h.zoo.primaryPresses === 1);
    } finally { h.ext.deactivate(); }
  });

  it("decide-approve followed immediately by a new ask records the new ask (the press race: late partial output of the pressed command does not clear it)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      // The pressed command runs; the task goes active again, then waits on
      // the NEXT ask — delivered while its text is still streaming (partial).
      h.zoo.emit("taskActive", "task-1");
      h.zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "command", text: "git commit -m x", partial: true } });
      h.zoo.emit("taskInteractive", "task-1");
      // Late partial output of the PRESSED command, arriving after the new
      // ask was recorded — the recorded live race (#97).
      h.zoo.say("task-1", "command_output", "…output of npm test…", true);
      // Same as test 1: until() resolves undefined, so read the alert after it.
      const newHash = sha256("command:git commit -m x");
      await until(() => alerts(h).some((m: any) => m.approvalHash === newHash), 15000);
      const alert = alerts(h).find((m: any) => m.approvalHash === newHash);
      assert.match(alert.body, /git commit -m x/, "the alert names the new ask, not the pressed one");
      const r2 = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:git commit -m x"), "next one");
      assert.strictEqual(r2.applied, true, `the second decision applies: ${JSON.stringify(r2)}`);
      await until(() => h.zoo.primaryPresses === 2);
    } finally { h.ext.deactivate(); }
  });

  it("an approval ask delivered only as a partial message is recorded (previously ignored)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "command", text: "npm run build", partial: true } });
      await until(() => fs.existsSync(approvalFile(h)), 5000);
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.text, "command:npm run build");
    } finally { h.ext.deactivate(); }
  });

  it("a non-approval ask (followup) in the ui log records nothing; decide answers NOT APPLIED", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "ask me something");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.uiSay("task-1", "text", "thinking");
      h.zoo.uiAsk("task-1", "followup", "what now?");
      await sleep(1500); // past the 500 ms grace
      assert.ok(!fs.existsSync(approvalFile(h)), "no pending approval is recorded for a followup ask");
      const alert = alerts(h)[0];
      if (alert) {
        assert.ok(!alert.approvalHash, "the not-captured alert carries no approvalHash");
        assert.match(alert.body, /not captured/i);
      }
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("followup:what now?"), "try");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /NOT APPLIED/);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed");
    } finally { h.ext.deactivate(); }
  });
});
