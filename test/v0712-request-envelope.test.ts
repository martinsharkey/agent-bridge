// #151: the request envelope. A dispatched request is persisted under
// .agent-bridge/requests/<msgId>.json (msgId, from, seat, ts, text — the exact
// assembled prompt sent to startNewTask — worktree, worktreeMain,
// commandSettings) before startNewTask runs; a reload whose host task is gone
// replays that text byte for byte in the resume task; the envelope is removed
// at the terminal outcome; and a start-up sweep that touches only requests/
// removes orphaned envelopes, but never the envelope of the msgId in the
// in-flight marker.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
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
  cancelCurrentTask() { this.stack = []; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
}

function mkFakeVscode(ws: string, zoo: FakeZoo) {
  return {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
}

function setup() {
  const ws = mkdtemp("ab-env-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  return { ws, zoo, fakeVscode: mkFakeVscode(ws, zoo) };
}

describe("#151: the request envelope (doorbell dispatch and resume)", () => {
  let origLoad: any;
  let current: any;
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

  async function start(reuseWs?: string) {
    if (reuseWs) {
      const zoo = new FakeZoo();
      current = { ws: reuseWs, zoo, fakeVscode: mkFakeVscode(reuseWs, zoo) };
    } else {
      current = setup();
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const envelopeFile = (ws: string, msgId: string) => path.join(ws, ".agent-bridge", "requests", `${msgId}.json`);

  it("(1) a dispatched request has an envelope with msgId, from, seat, ts and the exact assembled text", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    try {
      mb.sendMessage(ws, "claude", "zoo", "build the envelope thing");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      const inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      const file = envelopeFile(ws, inflight.msgId);
      assert.ok(fs.existsSync(file), `the envelope requests/${inflight.msgId}.json exists once the task is dispatched`);
      const env = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.strictEqual(env.msgId, inflight.msgId, "the envelope carries msgId");
      assert.strictEqual(env.from, "claude", "the envelope carries from");
      assert.strictEqual(env.seat, "zoo", "the envelope carries seat");
      assert.ok(typeof env.ts === "string", "the envelope carries ts");
      assert.strictEqual(env.text, zoo.tasks[0], "the envelope's text is the exact assembled prompt sent to startNewTask");
      assert.match(env.text, /build the envelope thing/, "the text is the request body inside the assembled prompt");
    } finally { try { first.ext.deactivate(); } catch {} }
  });

  it("(2) a resume with the host task gone replays the envelope text byte for byte", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let envelope: any;
    try {
      mb.sendMessage(ws, "claude", "zoo", "resume me byte for byte");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      await sleep(1200); // the step is journalled
      const inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      envelope = JSON.parse(fs.readFileSync(envelopeFile(ws, inflight.msgId), "utf8"));
    } finally { try { first.ext.deactivate(); } catch {} }
    // The host task is GONE after the reload; the fresh host counts tasks anew.
    const second = await start(ws);
    try {
      const zoo2 = second.zoo;
      await until(() => zoo2.tasks.length === 1, 15000);
      assert.match(zoo2.tasks[0], /You were interrupted; continue from here\./, "the resume keeps the interruption note");
      assert.ok(zoo2.tasks[0].includes(envelope.text), "the envelope text is contained in full, byte for byte");
    } finally { second.ext.deactivate(); }
  });

  it("(3) the envelope is deleted at the terminal outcome (finish)", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    try {
      mb.sendMessage(ws, "claude", "zoo", "finish me properly");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      const inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      const file = envelopeFile(ws, inflight.msgId);
      assert.ok(fs.existsSync(file), "the envelope exists while the task runs");
      // The task completes (completion_result ask) — a terminal outcome.
      zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "completion_result", text: "all done, envelope deleted" } });
      await until(() => !fs.existsSync(file), 8000);
    } finally { try { first.ext.deactivate(); } catch {} }
  });

  it("(4) the start-up sweep removes an orphaned envelope but never the in-flight one", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let inflight: any;
    let orphanFile: string;
    try {
      mb.sendMessage(ws, "claude", "zoo", "the live request");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      // An orphaned envelope: no in-flight marker points at it.
      orphanFile = envelopeFile(ws, "11111111-2222-3333-4444-555555555555");
      fs.mkdirSync(path.dirname(orphanFile), { recursive: true });
      fs.writeFileSync(orphanFile, JSON.stringify({ msgId: "11111111-2222-3333-4444-555555555555", from: "claude", seat: "zoo", ts: new Date().toISOString(), text: "orphan" }));
      // A file requests/ must never touch.
      fs.writeFileSync(path.join(path.dirname(orphanFile), "stray.txt"), "not an envelope");
    } finally { try { first.ext.deactivate(); } catch {} }
    // Reload: the doorbell sweeps requests/ at start-up. The in-flight request
    // is re-attached (its task is still in the stack: keep it live).
    const second = await start(ws);
    try {
      await sleep(1500);
      assert.ok(!fs.existsSync(orphanFile), "the orphaned envelope is swept at start-up");
      assert.ok(fs.existsSync(path.join(path.dirname(orphanFile), "stray.txt")), "the sweep touched only requests/ entries it owns");
      // The in-flight request's envelope survives: the sweep never deletes the
      // msgId in the in-flight marker.
      assert.ok(fs.existsSync(envelopeFile(ws, inflight.msgId)), "the in-flight request's envelope is never swept");
    } finally { second.ext.deactivate(); }
  });

  it("(5) if the envelope write fails there is an ERROR reply and no task started", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "must fail cleanly");
      // Make requests/ a FILE, so every envelope write inside it fails.
      const requestsPath = path.join(ws, ".agent-bridge", "requests");
      fs.writeFileSync(requestsPath, "not a folder");
      await sleep(2500);
      assert.strictEqual(zoo.tasks.length, 0, "no task was started");
      const reply = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.ok(reply, "an ERROR reply was sent");
      assert.match(reply.body, /ERROR: could not start/, "the reply is the start-failure ERROR");
    } finally { try { first.ext.deactivate(); } catch {} }
  });
});
