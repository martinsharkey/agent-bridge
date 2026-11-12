// Issue #180: false <seat>-approval alerts while an approved command runs.
// A `command_output` ask is NOT an approval — it is the host's "proceed while
// running" prompt shown while an ALREADY-APPROVED command runs (observed Zoo
// 3.93, corpora/vendor/zoo-code/observed/approve-buttons-3.93.md: only
// `tool`, `command`, `use_mcp_server` and `browser_action_launch` asks are
// answered by the Yes button). The approval-notify tick fired its
// "<seat>-approval" alert for that wait anyway — usually as the #48
// "not captured" fallback, because no approval-kind ask was recorded.
// Fix under test: the alert is sent only when the task's LATEST ask (tracked
// from the message events the doorbell already consumes) is an approval kind
// AND is unanswered (no newer message). When the latest ask is
// `command_output` (or any other non-approval kind), or it was answered,
// nothing is sent and approvalNotified stays false.
// Fake-host harness following test/v066-approve.test.ts.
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
async function until(cond: () => boolean, ms = 10000) {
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
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  // Zoo ui messages carry a ts (epoch ms) set when the message is created
  // (observed Zoo 3.91 bundle, corpora/vendor/zoo-code/observed/
  // delegation-events-3.91.md). The helpers default ts to Date.now(); the
  // answered-ask test passes an explicit newer ts.
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

// Notifications shown by the fake editor (owner notifications, #55).
let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v180-");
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

describe("agent-bridge v0.7.11 #180: a command_output ask is not an approval", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    // Short approval alert (default 20 s) so the whole file stays inside the
    // per-file test timeout.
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
    if (savedGrace === undefined) delete process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS; else process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = savedGrace;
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

  const alerts = (h: any) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === "zoo-approval" && m.to === "claude");

  it("a command ask, then a command_output ask, interactive past the grace: NO alert (it is the proceed-while-running prompt)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      // The approved command's flow: the command ask, then — once it runs —
      // the host's command_output ask ("proceed while running"), and the
      // task goes interactive on that wait. The old code fired a
      // zoo-approval alert here (usually the #48 "not captured" fallback).
      h.zoo.ask("task-1", "command", "npm test");
      h.zoo.ask("task-1", "command_output", "proceed while running?");
      h.zoo.emit("taskInteractive", "task-1");
      await sleep(1800); // well past the 500 ms grace, several ticks
      assert.strictEqual(alerts(h).length, 0, `no approval alert for a command_output wait (got ${alerts(h).length})`);
      assert.ok(!shown.some((s) => /is waiting for/.test(s.text)), "no owner approval-pending notification either");
    } finally { h.ext.deactivate(); }
  });

  it("a real waiting command ask: exactly ONE approval alert, carrying the hash", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      await sleep(1800); // several more ticks past the grace
      assert.strictEqual(alerts(h).length, 1, "exactly one alert, not one per tick");
      assert.strictEqual(alerts(h)[0].approvalHash, sha256("command:npm test"), "the alert carries the sha256 of kind:detail");
    } finally { h.ext.deactivate(); }
  });

  it("an ask answered before the grace: no alert (a newer message ended the wait)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await sleep(100); // let the ask's ts settle into the past
      // The ask is answered (the host auto-approved it, or a human clicked
      // fast): the command's output arrives non-partial with a ts NEWER than
      // the ask's. The old code kept waitingSince and fired the #48
      // "not captured" alert after the grace.
      h.zoo.say("task-1", "command_output", "…output of npm test…", Date.now() + 5); // strictly newer
      await sleep(1800); // well past the 500 ms grace, several ticks
      assert.strictEqual(alerts(h).length, 0, `no approval alert after the ask was answered (got ${alerts(h).length})`);
    } finally { h.ext.deactivate(); }
  });

  // #193 (seen live, 2026-11-11): a different approval ask replacing an
  // UNPRESSED pending prompt (vanished, or its decision landed NOT APPLIED)
  // must re-arm the alert. The 10-minute watchdog's message named the
  // replacement prompt ("ps -eo pid,command | grep v188") with its
  // approvalHash, so recordApprovalAsk97 HAD recorded the new ask — but
  // approvalNotified stayed true from the vanished prompt's alert (the
  // re-arm at the recordApprovalAsk97 call site runs only inside the
  // pressConfirm branch, i.e. only when a PRESSED prompt was replaced), so
  // the new, never-alerted prompt got no alert at all.
  it("#193: a different approval ask replacing an unpressed prompt re-arms the alert (one alert for the new prompt)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      // Prompt A: an approval ask that gets its one alert.
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      // Prompt A is never pressed and never answered: it just vanishes and a
      // DIFFERENT prompt takes its place (recordApprovalAsk97 rewrites the
      // pending record, but nothing resets the alert latch on this path).
      h.zoo.ask("task-1", "command", "ps -eo pid,command | grep v188");
      await sleep(1800); // well past the 500 ms grace, several ticks
      const seen = alerts(h);
      const forNew = seen.filter((m: any) => m.approvalHash === sha256("command:ps -eo pid,command | grep v188"));
      assert.strictEqual(forNew.length, 1, `exactly one alert for the replacement prompt (got ${forNew.length} of ${seen.length} total)`);
      assert.strictEqual(seen.filter((m: any) => m.approvalHash === sha256("command:npm test")).length, 1, "the first prompt keeps exactly its one alert");
    } finally { h.ext.deactivate(); }
  });

  // #193 guard: one alert PER PROMPT. The same prompt (same hash) seen again
  // must never re-alert — only a genuinely different ask re-arms the latch.
  it("#193 guard: the same prompt seen twice gets exactly one alert", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      await sleep(200); // let the first ask's ts settle into the past
      // The host re-shows the SAME prompt (e.g. it is re-emitted while still
      // waiting): kind and detail are unchanged, so the hash is unchanged.
      h.zoo.ask("task-1", "command", "npm test", Date.now() + 5);
      await sleep(1800); // well past the 500 ms grace, several ticks
      assert.strictEqual(alerts(h).length, 1, "still exactly one alert for the same prompt");
    } finally { h.ext.deactivate(); }
  });
});
