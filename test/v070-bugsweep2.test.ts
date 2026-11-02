// v0.7.0 bug sweep 2 (brief v070-bug-sweep-2): #48's fallback text, #45's
// queued-requester notice and `wake <seat>` report, #54's liveness rule in the
// doorbell's own isIdle (the one the v0.7.0 hot swap waits on).
//   #48: when no ask message was captured, the alert must say so explicitly,
//        with the task id and the last message seen — never a bare
//        "a human action in the panel (approval or input)".
//   #45: a request held > N minutes by an open host task gets one notice to
//        its requester; `agent-bridge wake <seat>` prints the seat's inbox
//        state and exits non-zero when the seat has no waker.
//   #54: a restored task that is not running does not make the doorbell busy:
//        isIdle applies the v0.6.2 liveness rule (the status command shows
//        "all doorbells idle"), so waitIdle — and the doorbell-only hot swap —
//        is not blocked by the very bug the update fixes.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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
const cli = path.join(root, "cli", "agent-bridge.mjs");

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
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: this.historyTs[id] ?? Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string, partial = false) { this.emit("message", { taskId, message: { type: "say", say, text, partial } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-v070b-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const commands: Record<string, () => any> = {};
  const infos: string[] = [];
  const fakeVscode = {
    window: {
      createOutputChannel: () => ({ appendLine: () => {} }),
      showInformationMessage: (m: string) => { infos.push(m); },
      showWarningMessage: () => {},
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; }, executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode, commands, infos };
}

describe("v0.7.0 bug sweep 2: #48 fallback text, #45 held notice + wake report, #54 isIdle liveness", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  const savedHeld = process.env.AGENT_BRIDGE_HELD_NOTICE_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "400";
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
    if (savedHeld === undefined) delete process.env.AGENT_BRIDGE_HELD_NOTICE_MS; else process.env.AGENT_BRIDGE_HELD_NOTICE_MS = savedHeld;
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

  // --- #48: the fallback alert names the task id and the last message seen ---

  it("#48: an alert with no captured ask says so explicitly, with the task id and the last message seen", { timeout: 25000 }, async () => {
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "400";
    const { ws, zoo, ext, mb } = await startPrepared(() => {});
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "long job");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // No ask message is captured (the doorbell missed the event): only
      // ordinary say output, then the task goes interactive (a wait).
      zoo.say("task-1", "text", "about to run the deploy step");
      zoo.emit("taskInteractive", "task-1");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "zoo-approval"), 15000);
      const alert = mb.transcript(ws, 50).find((m: any) => m.subject === "zoo-approval");
      assert.match(alert.body, /not captured/i, "the alert says the exact prompt was not captured");
      assert.match(alert.body, /task-1/, "the alert names the host task id");
      assert.match(alert.body, /about to run the deploy step/, "the alert carries the last message seen");
    } finally { ext.deactivate(); }
  });

  // --- #45: one queued notice to the requester of a request held by an open host task ---

  it("#45: a request held by a live host task gets one 'queued' notice to its requester, not silence", { timeout: 25000 }, async () => {
    process.env.AGENT_BRIDGE_HELD_NOTICE_MS = "300";
    const { ws, zoo, ext, mb } = await startPrepared((s) => {
      // A restored task the owner is actively working in: delivery must wait.
      s.zoo.stack = ["task-live"];
      s.zoo.history["task-live"] = "";
      s.zoo.historyTs["task-live"] = Date.now() - 60000;
    });
    try {
      zoo.emit("taskActive", "task-live");
      const req = mb.sendMessage(ws, "claude", "zoo", "queued behind the live task");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "queued" && m.to === "claude"), 15000);
      const note = mb.transcript(ws, 50).find((m: any) => m.subject === "queued" && m.to === "claude");
      assert.match(note.body, /task-live/, "the notice names the open host task");
      assert.match(note.body, /queued/i, "the notice says the request is queued");
      assert.match(note.body, new RegExp(req.id), "the notice names the request id");
      await sleep(1500);
      const notes = mb.transcript(ws, 50).filter((m: any) => m.subject === "queued" && m.to === "claude");
      assert.strictEqual(notes.length, 1, "exactly one notice, not one per tick");
      assert.strictEqual(zoo.tasks.length, 0, "the live task was not evicted");
    } finally { ext.deactivate(); }
  });

  // --- #54: the doorbell's own isIdle applies the liveness rule --------------

  it("#54: a restored task that is not running leaves the doorbell idle (the status command reports ready)", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, commands, infos } = await startPrepared((s) => {
      // Restored into the panel by the reload, but not running: no host event
      // since activation, and its history ts predates the window.
      s.zoo.stack = ["task-restored"];
      s.zoo.history["task-restored"] = "";
      s.zoo.historyTs["task-restored"] = Date.now() - 60000;
    });
    try {
      // Let the restored-idle check resolve (it queries the host history).
      await sleep(800);
      infos.length = 0;
      commands["agentBridge.status"]();
      const msg = infos[0] ?? "";
      assert.match(msg, /all doorbells idle/i, `the liveness rule leaves the doorbell idle, got: ${msg}`);
    } finally { ext.deactivate(); }
  });
});

// --- #45: `agent-bridge wake <seat>` reports the seat's inbox state ------------

describe("#45: wake <seat> reports the seat's inbox state and exits non-zero with no waker", () => {
  const tmpWs = () => {
    const ws = mkdtemp("ab-v070w-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
    return ws;
  };
  const envFor = (ws: string, seat = "claude") =>
    ({ ...process.env, AGENT_BRIDGE_NAME: seat, AGENT_BRIDGE_HOST_PROBE: "0", CLAUDE_PROJECT_DIR: ws }) as Record<string, string>;
  const runCli = (ws: string, args: string[]) =>
    execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env: envFor(ws) });

  it("prints the waiting inbox state of a live doorbell seat (exit 0)", async () => {
    const ws = tmpWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    mb.heartbeat(ws, "zoo", { inbox: "waiting: host task task-live open" });
    const outText = runCli(ws, ["wake", "zoo"]);
    assert.match(outText, /waiting: host task task-live open/, "the seat's inbox state is printed");
    assert.match(outText, /zoo/, "the seat is named");
  });

  it("exits non-zero when the seat has no waker (no seat record / dead pid)", async () => {
    const ws = tmpWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    // A seat whose pid is gone: nothing can wake it.
    const file = path.join(ws, ".agent-bridge", "agents", "zoo.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name: "zoo", lastSeen: new Date().toISOString(), pid: -999999, inbox: "attached" }));
    let code = 0;
    try {
      execFileSync(process.execPath, [cli, "--workspace", ws, "wake", "zoo"], { encoding: "utf8", env: envFor(ws), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e: any) {
      code = e.status;
    }
    assert.notStrictEqual(code, 0, "wake exits non-zero when the seat has no waker");
    // And a seat that never registered at all.
    let code2 = 0;
    try {
      execFileSync(process.execPath, [cli, "--workspace", ws, "wake", "ghost"], { encoding: "utf8", env: envFor(ws), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e: any) {
      code2 = e.status;
    }
    assert.notStrictEqual(code2, 0, "wake exits non-zero for an unknown seat");
  });
});

function exited(proc: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => proc.on("exit", (c) => resolve(c)));
}
