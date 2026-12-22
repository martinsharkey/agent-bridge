// #189: when the doorbell finds the prompt waiting now is not the one the
// lead decided, its DECISION NOT APPLIED message must name what is waiting
// now — the prompt's kind, its text truncated as the alerts truncate it, and
// the approvalHash that would decide it — or say plainly that nothing is
// pending. Fake-host harness following test/v066-approve.test.ts.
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
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v189-");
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

describe("agent-bridge #189: a NOT APPLIED decision says what is waiting now", () => {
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

  async function arrive(h: { ws: string; zoo: FakeZoo; mb: any }, body = "a task") {
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", body);
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    return req;
  }

  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  it("a stale hash while another prompt waits: the message carries the new prompt and its hash, and a decide with that hash applies", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      const stale = "npm run old";
      h.zoo.ask("task-1", "command", stale);
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      // The prompt moved on before the lead decided.
      const nowDetail = "npm run danger -- --long flag repeated".repeat(40);
      h.zoo.ask("task-1", "command", nowDetail);
      await sleep(200);
      const staleHash = sha256(`command:${stale}`);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", staleHash, "go ahead");
      assert.strictEqual(r.applied, false);
      // The not-applied note reaches the decider and names the waiting prompt.
      await until(() => msg(h, "decision-not-applied").length === 1, 8000);
      const note = msg(h, "decision-not-applied")[0];
      assert.strictEqual(note.to, "claude", "the note goes to the decider");
      assert.match(note.body, /command/, "the note names the waiting prompt's kind");
      assert.match(note.body, /npm run danger/, "the note quotes the waiting prompt's text (truncated as alerts are)");
      assert.ok(note.body.length < nowDetail.length + 500, `the prompt text is truncated as alerts are (note ${note.body.length} chars for a ${nowDetail.length}-char prompt)`);
      const nowHash = sha256(`command:${nowDetail}`);
      assert.ok(note.body.includes(nowHash), `the note carries the full approvalHash of the waiting prompt`);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed on a stale hash");
      // Deciding with the hash the note carried applies.
      const r2 = h.mb.decideApproval(h.ws, "claude", req.id, "approve", nowHash, "now the right one");
      assert.strictEqual(r2.applied, true, `the follow-up decide applies: ${r2.result}`);
      await until(() => h.zoo.primaryPresses === 1);
      assert.strictEqual(h.zoo.secondaryPresses, 0);
    } finally { h.ext.deactivate(); }
  });

  // v0.7.15 A3: a NOT APPLIED result never lies. When the seat's prompt
  // RECORD exists but the request id does not match, the note says the id
  // could not be matched and lists the prompt visible (kind, truncated
  // text, hash, no request id when none). "Nothing is waiting" only when
  // the record is genuinely empty.
  it("A3: a request-id mismatch with a recorded prompt says could not match and lists the prompt", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      // A prompt is recorded in the seat's prompt record for a DIFFERENT
      // (non-existent) request id: write it by hand, as an interrupt
      // instruction's prompt would appear.
      fs.mkdirSync(path.join(h.ws, ".agent-bridge"), { recursive: true });
      const promptText = "command:npm run other-job";
      fs.writeFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), JSON.stringify({ kind: "command", text: promptText, askTs: Date.now(), seenAt: Date.now() }));
      const staleHash = sha256("command:npm run old");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", staleHash, "go");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /could not match|not the one/i, `the result says the id could not be matched: ${r.result}`);
      await until(() => msg(h, "decision-not-applied").length === 1, 8000);
      const note = msg(h, "decision-not-applied")[0];
      assert.match(note.body, /npm run other-job|nothing is waiting/, `the note names what is visible rather than lying: ${note.body}`);
    } finally { h.ext.deactivate(); }
  });

  it("a stale hash with nothing pending: the message says nothing is waiting", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm run old");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      // The prompt is gone before the lead decides.
      h.zoo.say("task-1", "text", "moved on", Date.now() + 10);
      await until(() => !fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")), 8000);
      const staleHash = sha256("command:npm run old");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", staleHash, "go ahead");
      assert.strictEqual(r.applied, false);
      await until(() => msg(h, "decision-not-applied").length === 1, 8000);
      const note = msg(h, "decision-not-applied")[0];
      assert.strictEqual(note.to, "claude", "the note goes to the decider");
      assert.match(note.body, /nothing (is|was) (waiting|pending)|no (prompt|approval) (is|was) (waiting|pending)/i, `the note says nothing is waiting: ${note.body}`);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed");
    } finally { h.ext.deactivate(); }
  });
});
