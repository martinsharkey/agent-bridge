// Issue #76: stale in-flight requests.
// `agents` shows each seat's in-flight request id and its age in minutes. The
// doorbell clears an in-flight marker whose host task no longer exists (not in
// getCurrentTaskStack() and not in task history), audits the clear, and tells
// the requester `CLEARED STALE: …`, so the queue moves.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
  setConfigurationCalls = 0;
  async setConfiguration() { this.setConfigurationCalls++; }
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
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v067-"));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const commands: Record<string, () => any> = {};
  const infos: string[] = [];
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: (m: string) => { infos.push(m); } },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; } },
  };
  return { ws, zoo, fakeVscode, commands, infos };
}

describe("v0.6.7 stale in-flight requests (#76)", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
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

  async function startPrepared(prepare: (s: any, mb: any) => void) {
    const s = setup();
    const mb = await import(pathToFileURL(mailboxPath).href);
    prepare(s, mb);
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return { ...s, ext, mb };
  }

  // A request that was in flight before the reload, whose task no longer exists.
  function staleInflight(s: any, mb: any, taskId: string, ageMs = 40 * 60_000) {
    const req = mb.sendMessage(s.ws, "claude", "zoo", "work from before the reload");
    mb.readInbox(s.ws, "zoo", { ack: true });
    fs.writeFileSync(path.join(s.ws, ".agent-bridge", "inflight-zoo.json"), JSON.stringify({ msgId: req.id, from: "claude", taskId, startedAt: Date.now() - ageMs }));
    return req;
  }
  const replyTo = (mb: any, ws: string, id: string) => mb.transcript(ws, 200).find((m: any) => m.replyTo === id);
  const inflightPath = (ws: string) => path.join(ws, ".agent-bridge", "inflight-zoo.json");

  it("clears a stale in-flight marker whose host task no longer exists, audits it, and tells the requester CLEARED STALE", async () => {
    let req: any;
    const { ws, zoo, ext, mb } = await startPrepared((s, mb) => {
      req = staleInflight(s, mb, "task-vanished");
      // Not in the stack, and not in task history either: the task no longer exists.
      s.zoo.stack = [];
    });
    try {
      await until(() => !!replyTo(mb, ws, req.id));
      assert.match(replyTo(mb, ws, req.id).body, /^CLEARED STALE: /);
      assert.ok(!fs.existsSync(inflightPath(ws)), "stale inflight file removed");
      // Audited.
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(/inflight-cleared-stale/.test(audit), "audit records the stale clear");
      // The queue moves: a new request is started.
      mb.sendMessage(ws, "claude", "zoo", "next work after the stale clear");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /next work after the stale clear/);
    } finally { ext.deactivate(); }
  });

  it("does not clear an in-flight marker whose host task is still open in the stack", async () => {
    let req: any;
    const { ws, ext, mb } = await startPrepared((s, mb) => {
      req = staleInflight(s, mb, "task-open");
      s.zoo.stack = ["task-open"];
    });
    try {
      await sleep(1500);
      assert.ok(!replyTo(mb, ws, req.id), "no CLEARED STALE while the task is open");
      assert.ok(fs.existsSync(inflightPath(ws)), "inflight file kept while the task is open");
    } finally { ext.deactivate(); }
  });

  it("does not clear an in-flight marker whose host task exists in history (finished, still reported)", async () => {
    let req: any;
    const { ws, ext, mb } = await startPrepared((s, mb) => {
      req = staleInflight(s, mb, "task-in-history");
      s.zoo.stack = [];
      s.zoo.history["task-in-history"] = "";
    });
    try {
      await sleep(1500);
      assert.ok(!replyTo(mb, ws, req.id), "no CLEARED STALE while the task is in history");
      assert.ok(fs.existsSync(inflightPath(ws)), "inflight file kept while the task is in history");
    } finally { ext.deactivate(); }
  });

  it("listAgents reports the in-flight request id and its age in minutes", async () => {
    let req: any;
    const { ws, ext, mb } = await startPrepared((s, mb) => {
      req = staleInflight(s, mb, "task-live", 7 * 60_000);
      s.zoo.stack = ["task-live"];
    });
    try {
      await until(() => {
        const a = mb.listAgents(ws).find((x: any) => x.name === "zoo");
        return a && a.inflight;
      });
      const a = mb.listAgents(ws).find((x: any) => x.name === "zoo");
      assert.strictEqual(a.inflight.requestId, req.id);
      assert.strictEqual(a.inflight.taskId, "task-live");
      assert.ok(a.inflight.ageMinutes >= 6, `age in minutes reported (got ${a.inflight.ageMinutes})`);
    } finally { ext.deactivate(); }
  });
});
