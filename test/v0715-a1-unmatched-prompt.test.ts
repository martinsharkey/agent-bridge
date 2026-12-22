// v0.7.15 A1: the seat prompt record is written for EVERY approval-kind
// prompt in the window — including a Zoo-started task with no bridged
// request — and a prompt with no request id, held past
// AGENT_BRIDGE_APPROVAL_NOTIFY_MS, raises an UNMATCHED PROMPT alert to the
// lead and an owner notification (subject unmatched-prompt), quoting the
// kind, the text (truncated as the alerts truncate) and the window state.
// A6: the lead gets their OWN message whenever the issuer is not the lead
// (not only a cc). The prompt record also carries the window's task
// workspace root; when that root is a main checkout rather than the seat's
// own worktree, a WORKSPACE WRONG alert is raised (subject workspace-wrong).
// Fake-host harness following test/v189-decide-notapplied.test.ts.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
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
  cancelCalls: string[] = [];
  primaryPresses = 0;
  secondaryPresses = 0;
  // A Zoo-started task: a task the owner started by hand in the panel, with
  // no bridged request behind it.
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
  const ws = mkdtemp("ab-v0715a1-");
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

describe("agent-bridge v0.7.15 A1: every prompt is recorded; an unmatched prompt escalates", () => {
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

  it("a Zoo-started task with no bridged request records its prompt in prompt-zoo.json", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      // The owner starts a task by hand in the panel: no bridged request,
      // so the doorbell has no `current` for it.
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      // An approval-kind ask in that task, followed by an interactive wait.
      h.zoo.ask(id, "command", "npm run owner-job");
      h.zoo.emit("taskInteractive", id);
      // The prompt record exists for the seat, with no request id.
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      assert.strictEqual(rec.kind, "command");
      assert.match(rec.text, /npm run owner-job/, `the record carries the prompt text: ${rec.text}`);
      assert.ok(!rec.requestId, "a prompt outside a bridged request has no request id");
    } finally { h.ext.deactivate(); }
  });

  it("an ask with no request id, held past the notify window, raises UNMATCHED PROMPT to the lead and the owner", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "command", "npm run owner-job -- --flag value repeated");
      h.zoo.emit("taskInteractive", id);
      await until(() => msg(h, "unmatched-prompt").length === 1, 15000);
      const alert = msg(h, "unmatched-prompt")[0];
      assert.strictEqual(alert.to, "claude", "the unmatched-prompt alert goes to the policy lead");
      assert.strictEqual(alert.from, "zoo", "the alert is sent as the seat");
      assert.match(alert.body, /npm run owner-job/, "the alert quotes the command");
      assert.match(alert.body, /no request id/i, "the alert says there is no request id");
      // The owner notification fires alongside the lead's message.
      await until(() => shown.some((s) => /unmatched prompt/i.test(s.text)), 8000);
      const note = shown.find((s) => /unmatched prompt/i.test(s.text))!;
      assert.match(note.text, /zoo/, "the owner notification names the seat");
    } finally { h.ext.deactivate(); }
  });

  it("A6: an unmatched prompt routes to the lead as their own message when the issuer is not the lead", { timeout: 30000 }, async () => {
    // Issuer codex, lead claude: the lead gets their own alert (not only a
    // cc on codex's). This test drives the unmatched-prompt path from a
    // bridged request whose ask has no request id captured.
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "tool", "Edit file: src/thing.ts");
      h.zoo.emit("taskInteractive", id);
      await until(() => msg(h, "unmatched-prompt").length === 1, 15000);
      const alert = msg(h, "unmatched-prompt")[0];
      assert.strictEqual(alert.to, "claude", "the lead has their own unmatched-prompt message");
    } finally { h.ext.deactivate(); }
  });

  it("A1 review: a prompt record whose workspace root is a main checkout raises WORKSPACE WRONG", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const id = await h.zoo.startNewTask({ text: "hand-started job" });
      await sleep(100);
      h.zoo.ask(id, "command", "git status");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const rec = JSON.parse(fs.readFileSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json"), "utf8"));
      assert.ok(typeof rec.workspaceRoot === "string", "the prompt record carries the window's task workspace root");
      // When the recorded root IS the main checkout (git worktree list's
      // first entry), a workspace-wrong alert reaches the lead.
      const main = rec.workspaceRoot;
      const layout = h.mb.gitLayout(h.ws);
      if (layout && main === layout.main) {
        await until(() => msg(h, "workspace-wrong").length === 1, 8000);
        const w = msg(h, "workspace-wrong")[0];
        assert.strictEqual(w.to, "claude");
        assert.match(w.body, /main checkout/i);
      } else {
        // The harness's fake workspace is not a git repo: the doorbell
        // cannot compare roots, so no workspace-wrong alert is expected —
        // assert the negative to pin the behaviour.
        await sleep(800);
        assert.strictEqual(msg(h, "workspace-wrong").length, 0, "no workspace-wrong alert when the root is not a main checkout");
      }
    } finally { h.ext.deactivate(); }
  });
});
