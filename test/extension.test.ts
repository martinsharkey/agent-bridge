import { fileURLToPath, pathToFileURL } from "node:url";
// Exercises extension/extension.js against a fake `vscode` module and a fake
// Zoo API (an EventEmitter with startNewTask/sendMessage/getCurrentTaskStack).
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
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-ext-"));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  return { ws, zoo, fakeVscode };
}

describe("agent-bridge extension (fake Zoo)", () => {
  let origLoad: any;
  let current: any;
  before(() => {
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first (copies mailbox.mjs into extension/)");
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return current.fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => { Module._load = origLoad; });

  async function start() {
    current = setup();
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  it("restores bridge tools to Zoo's alwaysAllow on start", async () => {
    const { ws, ext } = await start();
    try {
      const allow = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].alwaysAllow;
      for (const t of ["reply", "wait_for_messages", "discover", "whoami", "send"]) assert.ok(allow.includes(t), `missing ${t}`);
    } finally { ext.deactivate(); }
  });

  it("sends exactly one reply when Zoo also calls the reply tool itself", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "do a thing");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /do NOT call the agent-bridge reply tool/);
      mb.replyTo(ws, "zoo", req.id, "answer via reply tool"); // Zoo answered through MCP anyway
      zoo.say("task-1", "completion_result", "answer via completion");
      zoo.ask("task-1", "completion_result");
      await sleep(300);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `expected 1 reply, got ${replies.length}`);
    } finally { ext.deactivate(); }
  });

  it("replies with the completion result when Zoo did not reply itself", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "another thing");
      await until(() => zoo.tasks.length === 1);
      zoo.say("task-1", "completion_result", "the result");
      zoo.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      assert.strictEqual(mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id).body, "the result");
    } finally { ext.deactivate(); }
  });

  it("never turns a broadcast into a Zoo task", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "*", "CR-0001 raised; claude applies it");
      await sleep(1500);
      assert.strictEqual(zoo.tasks.length, 0, "a broadcast is information, not a request to zoo");
      assert.strictEqual(mb.readInbox(ws, "zoo").length, 0, "it is marked read so it is not reconsidered");
      mb.sendMessage(ws, "claude", "zoo", "now a real request");
      await until(() => zoo.tasks.length === 1);
    } finally { ext.deactivate(); }
  });

  it("tells Zoo who it is, and that the requester is someone else", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "zoo", "apply the change");
      await until(() => zoo.tasks.length === 1);
      const text = zoo.tasks[0];
      assert.match(text, /You are seat `zoo` on agent-bridge: Zoo Code \(zoocodeorganization\.zoo-code 3\.83\.1\) running in IBM Bob - Insiders, model openai\/glm-5-3 \(detected/);
      assert.match(text, /Act only as zoo/);
      assert.match(text, /claude is another agent, not you/);
      const seat = mb.listAgents(ws).find((a: any) => a.name === "zoo");
      assert.strictEqual(seat.product, "Zoo Code");
      assert.strictEqual(seat.llm, "openai/glm-5-3");
    } finally { ext.deactivate(); }
  });

  it("alerts the requester when Zoo waits on the user (taskInteractive) for >20 s", { timeout: 40000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "needs an mcp tool");
      await until(() => zoo.tasks.length === 1);
      zoo.ask("task-1", "use_mcp_server", '{"toolName":"export_evidence_pack"}');
      zoo.emit("taskInteractive", "task-1");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "zoo-approval"), 30000);
      const alert = mb.transcript(ws, 50).filter((m: any) => m.subject === "zoo-approval");
      assert.strictEqual(alert.length, 1);
      assert.strictEqual(alert[0].to, "claude");
      assert.match(alert[0].body, /use_mcp_server/);
      assert.match(alert[0].body, new RegExp(req.id));
    } finally { ext.deactivate(); }
  });
});
