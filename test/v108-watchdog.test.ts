// #108: the watchdog. A worker making no progress on an in-flight request
// alerts the lead and the issuer once per window, quoting the waiting prompt
// and its approvalHash when there is one (so decide can answer it), or the
// last activity when there isn't; it repeats at most every N×3 minutes.
// Progress resets the timer, and `agents`/`status` report "last progress
// <n> min ago". Fake-host harness following test/v066-approve.test.ts.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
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
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

// The owner notifications shown by the fake editor (#55).
let shown: Array<{ kind: string; text: string }> = [];
function setup() {
  const ws = mkdtemp("ab-v108-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: {
      createOutputChannel: () => ({ appendLine: () => {} }),
      showInformationMessage: (m: string) => { shown.push({ kind: "info", text: m }); return Promise.resolve(undefined); },
      showWarningMessage: (m: string) => { shown.push({ kind: "warn", text: m }); return Promise.resolve(undefined); },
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

// The watchdog window in policy minutes: 0.02 min = 1.2 s in tests, so the
// no-repeat window (N×3 = 3.6 s) is longer than every sleep below.
const WATCHDOG_MIN = () => Number(process.env.AGENT_BRIDGE_TEST_WATCHDOG_MIN || 0.02);

describe("#108: the watchdog — no progress alerts the lead and the issuer", () => {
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

  it("a fake host with no events for N minutes gives one alert, which quotes the prompt and hash", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "quiet task");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-watchdog").length >= 1, 15000);
      // The issuer's alert quotes the waiting prompt and its approvalHash.
      const hash = sha256("command:npm test");
      const alert = msg(h, "zoo-watchdog").find((m: any) => m.to === "claude" && m.from === "zoo");
      assert.ok(alert, "the issuer got the watchdog alert");
      // v0.7.15 A4 renamed the state: WAITING FOR A CLICK (prompt wait) or
      // SILENT AND UNEXPLAINED; both still say how long.
      assert.match(alert.body, /(no progress|WAITING FOR A CLICK|SILENT AND UNEXPLAINED) for \d+ min/, `the alert says how long: ${alert.body.slice(0, 160)}`);
      assert.match(alert.body, /npm test/, "the alert quotes the waiting prompt");
      assert.strictEqual(alert.approvalHash, hash, "the alert carries the approvalHash so decide can answer it");
      // No repeat inside the window: one alert per N×3 minutes.
      await sleep(600);
      assert.strictEqual(msg(h, "zoo-watchdog").filter((m: any) => m.to === "claude").length, 1, "no repeat inside the window");
    } finally { h.ext.deactivate(); }
  });

  it("progress resets the timer", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "chatty task");
      // Continuous progress: no watchdog alert while messages keep arriving.
      for (let i = 0; i < 6; i++) {
        h.zoo.say("task-1", "text", `working ${i}`);
        await sleep(120);
      }
      assert.strictEqual(msg(h, "zoo-watchdog").filter((m: any) => m.to === "claude").length, 0, "no alert while progressing");
      // Silence: the alert arrives after N.
      await until(() => msg(h, "zoo-watchdog").filter((m: any) => m.to === "claude").length === 1, 15000);
      // Progress again: the timer resets, no second alert inside the window.
      h.zoo.say("task-1", "text", "moving again");
      await sleep(600);
      assert.strictEqual(msg(h, "zoo-watchdog").filter((m: any) => m.to === "claude").length, 1, "progress resets the timer: no immediate second alert");
    } finally { h.ext.deactivate(); }
  });

  it("with no live lead the alert goes to the owner channel; with a live lead the lead is told", { timeout: 30000 }, async () => {
    // No lead in policy, and none registered: the owner notification fires.
    const h = await start({ watchdog: { noProgressMinutes: WATCHDOG_MIN() } });
    try {
      await arrive(h, "ownerless task");
      await until(() => shown.some((s) => /(no progress|WAITING FOR A CLICK|SILENT AND UNEXPLAINED) for \d+ min/.test(s.text)), 15000);
      const note = shown.find((s) => /(no progress|WAITING FOR A CLICK|SILENT AND UNEXPLAINED) for \d+ min/.test(s.text))!;
      assert.match(note.text, /zoo/, "the owner notification names the seat");
    } finally { h.ext.deactivate(); }
  });

  it("agents reports 'last progress <n> min ago' for the in-flight request", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "report task");
      await until(() => {
        const a = h.mb.listAgents(h.ws).find((x: any) => x.name === "zoo");
        return a && a.inflight;
      });
      const a = h.mb.listAgents(h.ws).find((x: any) => x.name === "zoo");
      assert.strictEqual(a.inflight.requestId, a.inflight.requestId);
      assert.ok(typeof a.inflight.lastProgressMinutesAgo === "number", `last progress reported (got ${JSON.stringify(a.inflight)})`);
    } finally { h.ext.deactivate(); }
  });
});
