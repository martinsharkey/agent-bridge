// v0.7.15 A4 + A5: four distinct watchdog states and the silent-seat alert.
// The single "no progress for N min" alert is replaced by:
//   WAITING FOR A CLICK — a prompt record exists (kind, text, hash, command,
//                          both decide forms)
//   IDLE WITH QUEUE     — no current request, requests waiting (count, oldest age)
//   FINISHED AWAITING WORK — no current request, empty inbox
//   SILENT AND UNEXPLAINED — a current request, no host message for N min
// and A5: a fresh doorbell heartbeat with no host message and no journal
// note for watchdog.silentMinutes (default 5) raises an urgent silent-seat
// alert to the lead and the owner. Prompt-waiting silence is A4's WAITING
// FOR A CLICK, not A5. Same routing as today (issuer when there is one,
// lead, owner fallback).
// Fake-host harness following test/v108-watchdog.test.ts.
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

// Fractional minutes keep the tests fast: 0.05 min = 3 s.
const WATCHDOG_MIN = () => Number(process.env.AGENT_BRIDGE_TEST_WATCHDOG_MIN || 0.05);

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
  cancelCalls: string[] = [];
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
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem() { return undefined; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v0715a4-");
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

describe("agent-bridge v0.7.15 A4/A5: four distinct watchdog states and the silent-seat alert", () => {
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

  const subjects = (h: any) => h.mb.transcript(h.ws, 500).map((m: any) => m.subject);
  const bySubject = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  it("WAITING FOR A CLICK: a prompt record exists; the alert names kind, text, hash and both decide forms", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "waiting task");
      h.zoo.ask("task-1", "command", "npm run long-job");
      await until(() => bySubject(h, "zoo-watchdog").length >= 1, 15000);
      const alert = bySubject(h, "zoo-watchdog").find((m: any) => m.to === "claude")!;
      assert.ok(alert, "the issuer got the watchdog alert");
      assert.match(alert.body, /WAITING FOR A CLICK/, `the alert names the state: ${alert.body.slice(0, 200)}`);
      assert.match(alert.body, /command/, "the alert names the kind");
      assert.match(alert.body, /npm run long-job/, "the alert quotes the text");
      const hash = sha256("command:npm run long-job");
      assert.ok(alert.body.includes(hash) || alert.approvalHash === hash, "the alert carries the approvalHash");
      assert.match(alert.body, /decide/, "the alert names a decide form");
    } finally { h.ext.deactivate(); }
  });

  it("SILENT AND UNEXPLAINED: a current request with no host message for N min", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "quiet task");
      // No ask, no message: the request is in flight and the host is silent.
      await until(() => bySubject(h, "zoo-watchdog").some((m: any) => m.to === "claude"), 15000);
      const alert = bySubject(h, "zoo-watchdog").find((m: any) => m.to === "claude" && /SILENT AND UNEXPLAINED/.test(m.body));
      assert.ok(alert, `the alert names the state: ${bySubject(h, "zoo-watchdog").map((m: any) => m.body.slice(0, 80)).join(" | ")}`);
    } finally { h.ext.deactivate(); }
  });

  it("IDLE WITH QUEUE: no current request, requests waiting", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      // A live host task holds delivery, so the request waits in the queue
      // with no current: the IDLE WITH QUEUE state.
      h.zoo.emit("taskActive", "task-live");
      h.mb.sendMessage(h.ws, "claude", "zoo", "queued behind the live task");
      await until(() => bySubject(h, "zoo-watchdog").some((m: any) => m.to === "claude" && /IDLE WITH QUEUE/.test(m.body)), 15000);
      const alert = bySubject(h, "zoo-watchdog").find((m: any) => m.to === "claude" && /IDLE WITH QUEUE/.test(m.body))!;
      assert.match(alert.body, /1 request|1 waiting|requests waiting/i, "the alert counts the waiting requests");
    } finally { h.ext.deactivate(); }
  });

  it("FINISHED AWAITING WORK: no current request, empty inbox", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      // Nothing arrives at all: the seat finishes activation with no work.
      await until(() => bySubject(h, "zoo-watchdog").some((m: any) => /FINISHED AWAITING WORK/.test(m.body)), 15000);
      const alert = bySubject(h, "zoo-watchdog").find((m: any) => /FINISHED AWAITING WORK/.test(m.body))!;
      assert.ok(alert, "the finished-awaiting-work alert exists");
      // The routing: with a live lead it is the lead's own message.
      assert.ok(alert.to === "claude" || alert.to === "owner" || alert.from === "zoo", "routed to the lead or owner fallback");
    } finally { h.ext.deactivate(); }
  });

  it("A5: heartbeat with no host message and no journal note for silentMinutes raises silent-seat", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN(), silentMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "quiet task");
      // No host message, no journal note: the urgent silent-seat alert fires.
      await until(() => bySubject(h, "silent-seat").length >= 1, 15000);
      const alert = bySubject(h, "silent-seat")[0];
      assert.ok(alert.to === "claude" || alert.from === "zoo", "the silent-seat alert is routed to the lead");
      await until(() => shown.some((s) => /silent/i.test(s.text)), 8000);
    } finally { h.ext.deactivate(); }
  });

  it("A5: a prompt wait is WAITING FOR A CLICK, never silent-seat", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN(), silentMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "waiting task");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => bySubject(h, "zoo-watchdog").some((m: any) => /WAITING FOR A CLICK/.test(m.body)), 15000);
      await sleep(600);
      assert.strictEqual(bySubject(h, "silent-seat").length, 0, "a prompt wait never raises silent-seat");
    } finally { h.ext.deactivate(); }
  });
});
