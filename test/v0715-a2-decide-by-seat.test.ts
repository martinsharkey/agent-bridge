// v0.7.15 A2: decide by seat. A prompt the doorbell recorded outside any
// bridged request (an interrupt-instruction prompt, a Zoo-started task) can
// still be decided: decideSeatApproval(ws, by, seat, decision, hash, reason)
// — authority: the policy lead or the human seat only, never the seat
// itself — reads prompt-<seat>.json, matches by hash, writes
// decision-<seat>.json with requestId null, and the doorbell presses for the
// CURRENT prompt when the hash matches. Fake-host harness following
// test/v189-decide-notapplied.test.ts.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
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
async function until(cond: () => boolean, ms = 8000) {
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
  cancelCalls: string[] = [];
  primaryPresses = 0;
  secondaryPresses = 0;
  sentTexts: string[] = [];
  async startNewTask({ text }: { text: string }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage(text: string) { this.sentTexts.push(text); }
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  cancelCurrentTask() { this.cancelCalls.push(this.stack[0]); }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v0715a2-");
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
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("agent-bridge v0.7.15 A2: decide by seat for prompts without a request id", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "500";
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

  async function start(policy?: object) {
    shown = [];
    current = setup();
    if (policy) {
      fs.mkdirSync(path.join(current.ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    if (ext._ownerNotified) ext._ownerNotified.clear();
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  async function arrive(h: { ws: string; zoo: FakeZoo; mb: any }, body = "a task") {
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", body);
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    return req;
  }

  it("a Zoo-started task's prompt is decided by seat: the lead's approve presses primary", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "command", "npm run owner-job");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      const hash = sha256(rec.text);
      const r = h.mb.decideSeatApproval(h.ws, "claude", "zoo", "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, `the by-seat decision applies: ${r.result}`);
      await until(() => h.zoo.primaryPresses === 1, 8000);
      assert.strictEqual(h.zoo.secondaryPresses, 0, "nothing rejected");
    } finally { h.ext.deactivate(); }
  });

  it("a reject by seat delivers the reason to the worker as feedback", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "command", "npm run risky --force");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      const hash = sha256(rec.text);
      const r = h.mb.decideSeatApproval(h.ws, "claude", "zoo", "reject", hash, "use the safe flag");
      assert.strictEqual(r.applied, true, `the by-seat rejection applies: ${r.result}`);
      await until(() => h.zoo.sentTexts.length === 1, 8000);
      assert.match(h.zoo.sentTexts[0], /use the safe flag/, "the reason is delivered as the rejection's feedback");
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing approved");
    } finally { h.ext.deactivate(); }
  });

  it("a seat never decides its own prompt; a stale hash is NOT APPLIED and says what is waiting", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "command", "npm run owner-job");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      const hash = sha256(rec.text);
      // The seat itself may not decide its own prompt.
      assert.throws(() => h.mb.decideSeatApproval(h.ws, "zoo", "zoo", "approve", hash, "me"), /cannot decide its own|not the lead/i, "the seat is refused");
      // A stale hash: not applied, and the result names the waiting prompt.
      const stale = sha256("command:something else entirely");
      const r = h.mb.decideSeatApproval(h.ws, "claude", "zoo", "approve", stale, "go");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /npm run owner-job/, "the NOT APPLIED result names the waiting prompt");
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing pressed on a stale hash");
    } finally { h.ext.deactivate(); }
  });

  it("an interrupt-with-instruction prompt (a bridged request, ask recorded, then interrupted) is decided by seat", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      // The task is interrupted with an instruction; the instruction's task
      // shows a tool ask with no tracked request behind it.
      h.mb.interruptSeat(h.ws, "claude", "zoo", "off task", "run the narrow test only");
      await until(() => h.zoo.cancelCalls.length >= 1, 8000);
      await until(() => h.zoo.tasks.length >= 2, 8000);
      const id = h.zoo.stack[0];
      h.zoo.ask(id, "tool", "Edit file: tests/narrow.ts");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      const hash = sha256(rec.text);
      const r = h.mb.decideSeatApproval(h.ws, "claude", "zoo", "approve", hash, "go");
      assert.strictEqual(r.applied, true, `the interrupt-instruction prompt is decided by seat: ${r.result}`);
      await until(() => h.zoo.primaryPresses === 1, 8000);
    } finally { h.ext.deactivate(); }
  });
});
