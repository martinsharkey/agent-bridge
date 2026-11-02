// Issue #29: false "waiting for a human approval" alerts.
// Three recorded cases (2026-10-29/30): the doorbell alerted on commands the
// host had auto-approved (allow list) that then ran to completion — `npm test`,
// `npx -y -p node@20.12.2 ...`. Cause: the ask sets pendingApproval, but the
// command's streaming output arrives as partial messages, which the message
// handler skips entirely, so pendingApproval is never cleared and the alert
// fires after the grace period. Fix: an ask that the host answered — further
// output for the task whose own ts is newer than the ask's (even partial:
// the auto-approved command's output starts after the ask), or the task
// going active again — is no longer pending; the alert fires only for an ask
// still unanswered after the grace period.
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
async function until(cond: () => boolean, ms = 10000) {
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
  // Zoo ui messages carry a ts (epoch ms) set when the message is created
  // (observed Zoo 3.91 bundle, corpora/vendor/zoo-code/observed/
  // delegation-events-3.91.md). The partial command output in cases 1 and 2
  // starts AFTER the ask, so its ts is newer — exactly what the doorbell's
  // #97 rule needs to clear the record.
  say(taskId: string, say: string, text: string, partial = false, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, partial, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

function setup() {
  const ws = mkdtemp("ab-v067a-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  return { ws, zoo, fakeVscode };
}

describe("v0.6.7 false approval alerts (#29)", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "400"; // short grace for tests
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

  async function start() {
    current = setup();
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const approvalAlert = (mb: any, ws: string, reqId: string) =>
    mb.transcript(ws, 200).find((m: any) => m.replyTo !== reqId && m.subject === "zoo-approval" && m.to === "claude" && m.body.includes(reqId));

  async function startRequest(s: any, mb: any) {
    const req = mb.sendMessage(s.ws, "claude", "zoo", "run the suite");
    await until(() => s.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s.ws, ".agent-bridge", "inflight-zoo.json")));
    return req;
  }

  it("case 1 (npm test, 20:50:50Z): no alert when the host auto-approves and the command streams partial output", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = await startRequest(s, s.mb);
      // The ask for npm test; the host auto-approves it (allow list) and the
      // command's output streams as PARTIAL messages — the recorded case.
      s.zoo.ask("task-1", "command", "npm test");
      await sleep(100);
      s.zoo.say("task-1", "command_output", "> agent-bridge@0.6.6 test", true);
      await sleep(100);
      s.zoo.say("task-1", "command_output", "ℹ pass 222", true);
      await sleep(1200); // past the 400 ms grace
      assert.ok(!approvalAlert(s.mb, s.ws, req.id), "no approval alert: the ask was answered by the host");
    } finally { s.ext.deactivate(); }
  });

  it("case 2 (npx node@20.12.2, 21:04:46Z): no alert when the run is already in progress (partial output after the ask)", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = await startRequest(s, s.mb);
      s.zoo.ask("task-1", "command", "npx -y -p node@20.12.2 node scripts/run-tests.mjs");
      await sleep(50);
      // The run was already 25 s in: output keeps streaming after the ask.
      s.zoo.say("task-1", "command_output", "ok 1 - mailbox delivers", true);
      await sleep(1200);
      assert.ok(!approvalAlert(s.mb, s.ws, req.id), "no approval alert for a run already in progress");
    } finally { s.ext.deactivate(); }
  });

  it("case 3 (npm test, 21:16:31Z): no alert when the task goes active again after the ask (command running)", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = await startRequest(s, s.mb);
      s.zoo.ask("task-1", "command", "npm test");
      await sleep(50);
      // The host approved and the task is working again (pid observed running).
      s.zoo.emit("taskActive", "task-1");
      await sleep(1200);
      assert.ok(!approvalAlert(s.mb, s.ws, req.id), "no approval alert: the task went back to work");
    } finally { s.ext.deactivate(); }
  });

  it("a genuinely unanswered ask still alerts after the grace period", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = await startRequest(s, s.mb);
      s.zoo.ask("task-1", "command", "rm -rf /important");
      await until(() => !!approvalAlert(s.mb, s.ws, req.id), 8000);
      assert.match(approvalAlert(s.mb, s.ws, req.id).body, /rm -rf \/important/);
    } finally { s.ext.deactivate(); }
  });
});
