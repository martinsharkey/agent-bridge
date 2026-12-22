import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp } from "./helpers/temp-dir.js";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(cond: () => boolean, ms = 10000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  async startNewTask({ text }: { text: string }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "test-model", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  cancelCurrentTask() { this.stack = []; }
  async sendMessage() {}
  async pressPrimaryButton() {}
  async pressSecondaryButton() {}
  delegate(parent: string, child: string) { this.emit("taskDelegated", parent, child); }
  ask(taskId: string, ask: string, text: string, ts = Date.now()) {
    this.emit("message", { taskId, message: { type: "ask", ask, text, ts } });
  }
}

function setup() {
  const ws = mkdtemp("ab-v218-doorbell-");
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
      getExtension: (id: string) => id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("v218 doorbell approval and delegated-subtask alerts", () => {
  let originalLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedApprovalNotify = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-v218-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "300";
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    originalLoad = Module._load;
    Module._load = function (request: string, ...args: unknown[]) {
      if (request === "vscode") return current.fakeVscode;
      return originalLoad.call(this, request, ...args);
    };
  });
  after(() => {
    Module._load = originalLoad;
    if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
    if (savedApprovalNotify === undefined) delete process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS; else process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = savedApprovalNotify;
  });

  async function start(policy: object) {
    current = setup();
    fs.mkdirSync(path.join(current.ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const alerts = (h: any, to: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.from === "zoo" && (m.to === to || m.cc?.includes(to)) && m.subject === "zoo-approval");

  it("always alerts the lead and re-alerts when a prompt hash changes within the same request", { timeout: 20000 }, async () => {
    const h = await start({ lead: "codex" });
    try {
      const request = h.mb.sendMessage(h.ws, "claude", "zoo", "perform configured work");
      await until(() => h.zoo.tasks.length === 1);
      h.zoo.ask("task-1", "command", "npm run first");
      await until(() => alerts(h, "claude").length === 1 && alerts(h, "codex").length === 1, 8000);

      h.zoo.ask("task-1", "command", "npm run changed");
      await until(() => alerts(h, "claude").length === 2 && alerts(h, "codex").length === 2, 8000);
      const updated = alerts(h, "codex")[1];
      assert.strictEqual(updated.replyTo, undefined, "approval alert is an alert, not a terminal reply");
      assert.strictEqual(updated.approvalHash, h.mb.approvalHash("command", "npm run changed"));
      assert.deepStrictEqual(updated.cc, ["codex"], "the lead gets the same alert as a copied recipient without duplicating the mailbox event");
      assert.strictEqual(alerts(h, "claude").length, 2, "the requester receives the initial and changed-prompt alerts");
      assert.strictEqual(alerts(h, "codex").length, 2, "the lead receives both prompt alerts");
      assert.strictEqual(h.mb.readInbox(h.ws, "codex", { filter: (m: any) => m.subject === "zoo-approval" }).length, 2, "the mailbox routes copied alerts to the lead");
      assert.match(updated.body, new RegExp(request.id));
    } finally { h.ext.deactivate(); }
  });

  it("raises a configured subtask-stalled alert with interrupt guidance and supports an instruction", { timeout: 20000 }, async () => {
    const h = await start({ lead: "codex", subtasks: { stallMinutes: 0.01 }, interruptibleBy: { zoo: ["codex"] } });
    try {
      h.mb.sendMessage(h.ws, "claude", "zoo", "delegate this work");
      await until(() => h.zoo.tasks.length === 1);
      h.zoo.delegate("task-1", "task-2");
      await until(() => h.mb.transcript(h.ws, 500).some((m: any) => m.from === "zoo" && m.to === "codex" && m.subject === "subtask-stalled"), 8000);
      const alert = h.mb.transcript(h.ws, 500).find((m: any) => m.from === "zoo" && m.to === "codex" && m.subject === "subtask-stalled");
      assert.match(alert.body, /task-2/);
      assert.match(alert.body, /interrupt/i);

      const result = h.mb.interruptSeat(h.ws, "codex", "zoo", "subtask stalled", "Inspect the current work and continue safely");
      assert.strictEqual(result.applied, true);
      const queuedInstruction = h.mb.allMessages(h.ws).find((m: any) => m.to === "zoo" && m.subject === "interrupt");
      assert.ok(queuedInstruction, "the requested instruction is queued for the target seat");
      assert.match(queuedInstruction.body, /continue safely/);
    } finally { h.ext.deactivate(); }
  });
});
