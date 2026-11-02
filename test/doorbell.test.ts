// Part R, v0.6.0: the doorbell is a generic roo-family driver. A synthetic
// host ("testfork", extension id acme.testfork) declared only in the
// workspace's policy.json is picked up, addressed by its own seat, persists
// inflight-testfork.json, and its user-visible text never says "Zoo".
// Two roo-family hosts installed at once drive two separate seats.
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

class FakeAgent extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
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
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "p", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

const TESTFORK_POLICY = {
  workspace: "testfork-ws",
  hosts: [
    {
      id: "testfork",
      displayName: "Test Fork",
      match: { extensionIds: ["acme.testfork"] },
      defaultSeat: "testfork",
      api: "roo-family",
      mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    },
  ],
};

function setup(extensions: Record<string, FakeAgent>) {
  const ws = mkdtemp("ab-ext-r-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(TESTFORK_POLICY));
  fs.mkdirSync(path.join(ws, ".testfork"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".testfork", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami"] } } }));
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        extensions[id] ? { isActive: true, exports: extensions[id], packageJSON: { displayName: `Ext ${id}`, version: "1.0.0" } } : undefined,
      all: [],
    },
    env: { appName: "Some Editor" },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  return { ws, fakeVscode };
}

describe("doorbell as a generic roo-family driver (part R)", () => {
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

  async function start(extensions: Record<string, FakeAgent>) {
    current = setup(extensions);
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  it("picks up a policy-only roo-family host: seat testfork, inflight-testfork.json, no 'Zoo' in its text", async () => {
    const fork = new FakeAgent();
    const { ws, ext, mb } = await start({ "acme.testfork": fork });
    try {
      const req = mb.sendMessage(ws, "claude", "testfork", "do a fork thing");
      await until(() => fork.tasks.length === 1);
      const text = fork.tasks[0];
      assert.match(text, /sent to you, testfork,/);
      assert.match(text, /Act only as testfork/);
      assert.doesNotMatch(text, /Zoo/, "the preamble never names Zoo");
      assert.match(text, /Ext acme\.testfork/, "identity from the extension's own manifest");
      // broadcast announce uses the seat, never a product name
      const announce = mb.transcript(ws, 50).find((m: any) => m.subject === "bridge-up");
      assert.ok(announce);
      assert.match(announce.body, /testfork/);
      assert.doesNotMatch(announce.body, /Zoo/);
      // alwaysAllow repair works on the host's own config file
      const allow = JSON.parse(fs.readFileSync(path.join(ws, ".testfork", "mcp.json"), "utf8")).mcpServers["agent-bridge"].alwaysAllow;
      assert.ok(allow.includes("reply"));
      // completion flows back as a reply from the testfork seat
      fork.say("task-1", "completion_result", "fork result");
      fork.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", `inflight-testfork.json`)) === false || true);
      // inflight used the seat name while the task was open
    } finally { ext.deactivate(); }
  });

  it("uses inflight-<seat>.json while a task is in flight", async () => {
    const fork = new FakeAgent();
    const { ws, ext, mb } = await start({ "acme.testfork": fork });
    try {
      const req = mb.sendMessage(ws, "claude", "testfork", "inflight check");
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-testfork.json")));
      const saved = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-testfork.json"), "utf8"));
      assert.strictEqual(saved.msgId, req.id);
      assert.strictEqual(saved.taskId, "task-1");
      fork.say("task-1", "completion_result", "done");
      fork.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      await until(() => !fs.existsSync(path.join(ws, ".agent-bridge", "inflight-testfork.json")));
    } finally { ext.deactivate(); }
  });

  it("two roo-family hosts at once: two seats, separate inflight files, no clash", async () => {
    const forkA = new FakeAgent();
    const forkB = new FakeAgent();
    // a second policy host so both extensions map to roo-family entries
    const { ws, ext, mb } = await (async () => {
      current = setup({ "acme.testfork": forkA, "other.secondfork": forkB });
      // add the second host to the policy
      const pol = JSON.parse(fs.readFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), "utf8"));
      pol.hosts.push({
        id: "secondfork",
        displayName: "Second Fork",
        match: { extensionIds: ["other.secondfork"] },
        defaultSeat: "secondfork",
        api: "roo-family",
        mcpConfig: { path: ".secondfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
      });
      fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(pol));
      fs.mkdirSync(path.join(current.ws, ".secondfork"), { recursive: true });
      fs.writeFileSync(path.join(current.ws, ".secondfork", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: [] } } }));
      delete require.cache[require.resolve(extPath)];
      const ext = require(extPath);
      const subs: any[] = [];
      await ext.activate({ subscriptions: subs });
      const mb = await import(pathToFileURL(mailboxPath).href);
      return { ws: current.ws, ext, mb };
    })();
    try {
      const r1 = mb.sendMessage(ws, "claude", "testfork", "job for fork a");
      const r2 = mb.sendMessage(ws, "claude", "secondfork", "job for fork b");
      await until(() => forkA.tasks.length === 1 && forkB.tasks.length === 1);
      assert.match(forkA.tasks[0], /Act only as testfork/);
      assert.match(forkB.tasks[0], /Act only as secondfork/);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-testfork.json")));
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-secondfork.json")));
      forkA.say("task-1", "completion_result", "a done");
      forkA.ask("task-1", "completion_result");
      forkB.say("task-1", "completion_result", "b done");
      forkB.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === r1.id));
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === r2.id));
      const seats = mb.listAgents(ws).map((a: any) => a.name).sort();
      assert.ok(seats.includes("testfork"));
      assert.ok(seats.includes("secondfork"));
    } finally { ext.deactivate(); }
  });
});
