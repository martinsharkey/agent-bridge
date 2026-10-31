// v0.7.1 (issues #86 + #88, built together because they touch the same area):
//
// #88 Deadlock: the update's no-prompt reload waits for every doorbell host's
// task stack to empty (waitIdle), but a worker blocked on an approval only the
// NEW release's `decide` could answer never goes idle, so the reload never
// happens and the worker stays stuck. Fixes, with #86's authority model:
//   (a) a `reload` request over the bridge — lead or human seat only, audited —
//       writes <bridgeRoot>/reload-<seat>.json; the seat's doorbell consumes it
//       on its next tick and reloads its own window. v0.7.0's journal and
//       auto-resume bring the worker's task back.
//   (b) waitIdle treats a host whose ONLY open task is blocked on an approval
//       prompt, unchanged for longer than a set time, as reloadable, and tells
//       the lead (broadcast) before it reloads.
//
// #86: an agent can't trigger an update check — only the command palette or the
// 6-hour timer can. Fix: an `update_check` request over the bridge
// (lead/human only, audited) writes <bridgeRoot>/update-check.json; the
// doorbell's updater picks it up on its next tick, runs checkForUpdates(true)
// once (never twice concurrently) and broadcasts the result.
//
// Tests (from the issues' acceptance lists):
//   - a worker blocked on an approval doesn't block the shim reload forever;
//   - the lead's `reload` reloads and the task resumes;
//   - a non-lead seat is refused;
//   - a lead's update_check runs one check and replies with the result;
//   - a non-lead seat is refused and audited;
//   - a check already in progress is not run twice.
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
const { Updater } = require(path.join(root, "extension", "updater.js"));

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

function setup() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-v071-"));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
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

describe("v0.7.1 #88: waitIdle vs a worker blocked on an approval", () => {
  it("a seat blocked on an approval for longer than the grace period is reloadable", async () => {
    const events: string[] = [];
    const u = new Updater({
      home: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-v071-h-")), "home"),
      build: [[process.execPath, ["-e", "process.exit(0)"]]],
      log: () => {},
      isIdle: () => false,
      busySeats: () => ["zoo"],
      workspaces: () => [],
      pollMs: 5,
      // Reloadable after 50 ms of an unchanged approval-blocked seat.
      reloadBlockedAfterMs: 50,
      approvalBlockedSeats: () => ["zoo"],
      broadcast: (t: string) => { events.push(t); },
      reload: async () => { events.push("reload"); },
    });
    const r = await u.waitIdle(6);
    assert.strictEqual(r, true, "waitIdle resolves true once the only busy seat is approval-blocked past the grace period");
    assert.ok(events.some((e) => e.includes("zoo") && /reload/i.test(e) !== false), "the lead was told before the reload");
  });

  it("a seat busy on real work (not approval-blocked) still defers the reload", async () => {
    const u = new Updater({
      home: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-v071-h-")), "home"),
      build: [[process.execPath, ["-e", "process.exit(0)"]]],
      log: () => {},
      isIdle: () => false,
      busySeats: () => ["zoo"],
      workspaces: () => [],
      pollMs: 5,
      reloadBlockedAfterMs: 50,
      approvalBlockedSeats: () => [],
      broadcast: () => {},
      reload: async () => {},
    });
    const r = await u.waitIdle(4);
    assert.strictEqual(r, false, "an ordinary busy seat still defers the reload");
  });

  it("an approval-blocked seat younger than the grace period still waits", async () => {
    const u = new Updater({
      home: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-v071-h-")), "home"),
      build: [[process.execPath, ["-e", "process.exit(0)"]]],
      log: () => {},
      isIdle: () => false,
      busySeats: () => ["zoo"],
      workspaces: () => [],
      pollMs: 5,
      reloadBlockedAfterMs: 10_000,
      approvalBlockedSeats: () => ["zoo"],
      broadcast: () => {},
      reload: async () => {},
    });
    const r = await u.waitIdle(3);
    assert.strictEqual(r, false, "within the grace period the approval-blocked seat still blocks");
  });
});

describe("v0.7.1 #86+#88: reload and update_check over the bridge (mailbox authority)", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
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
    current = setup();
    if (policy) {
      fs.mkdirSync(path.join(current.ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const LEAD_POLICY = { workspace: "w", lead: "claude", handles: { zoo: "z" } };

  it("the lead's reload writes the doorbell instruction and is audited; the doorbell reloads its own window", { timeout: 20000 }, async () => {
    const { ws, ext, mb } = await start(LEAD_POLICY);
    try {
      const r = mb.reloadSeat(ws, "claude", "zoo", "stuck on an approval only the new release can answer");
      assert.strictEqual(r.applied, true);
      assert.strictEqual(r.target, "zoo");
      const file = path.join(ws, ".agent-bridge", "reload-zoo.json");
      assert.ok(fs.existsSync(file), "the reload instruction file exists for the doorbell");
      const inst = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.strictEqual(inst.by, "claude");
      assert.ok(String(inst.reason).includes("approval"), "the reason rides along");
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(audit.includes('"seat-reload"'), "the reload is audited");
    } finally { ext.deactivate(); }
  });

  it("a non-lead seat is refused and the refusal is audited", { timeout: 20000 }, async () => {
    const { ws, ext, mb } = await start(LEAD_POLICY);
    try {
      assert.throws(() => mb.reloadSeat(ws, "zoo", "zoo", "self reload"), /lead/);
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(audit.includes('"seat-reload-refused"'), "the refusal is audited");
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "reload-zoo.json")), "no instruction was written");
    } finally { ext.deactivate(); }
  });

  it("the human seat may reload a worker", { timeout: 20000 }, async () => {
    const { ws, ext, mb } = await start(LEAD_POLICY);
    try {
      const r = mb.reloadSeat(ws, "human", "zoo", "owner at the terminal");
      assert.strictEqual(r.applied, true);
    } finally { ext.deactivate(); }
  });

  it("the lead's update_check writes the request and is audited; a non-lead is refused and audited; the in-flight marker prevents a second run", { timeout: 20000 }, async () => {
    const { ws, ext, mb } = await start(LEAD_POLICY);
    try {
      const r = mb.requestUpdateCheck(ws, "claude");
      assert.strictEqual(r.requested, true);
      const file = path.join(ws, ".agent-bridge", "update-check.json");
      assert.ok(fs.existsSync(file), "the update-check request file exists");
      assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).by, "claude");
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(audit.includes('"update-check-requested"'), "the request is audited");
      // A second request while the first is still pending is not run twice.
      const again = mb.requestUpdateCheck(ws, "claude");
      assert.strictEqual(again.requested, false, "a check already in progress is not requested twice");
      // A non-lead seat is refused.
      assert.throws(() => mb.requestUpdateCheck(ws, "zoo"), /lead/);
      assert.ok(fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").includes('"update-check-refused"'), "the refusal is audited");
    } finally { ext.deactivate(); }
  });

  it("the doorbell consumes a reload request: the lead's reload reloads and the task resumes through the journal", { timeout: 20000 }, async () => {
    const { ws, zoo, ext, mb } = await start(LEAD_POLICY);
    let reloaded = false;
    let ext2: any = null; // the reloaded window's extension instance
    // executeCommand("workbench.action.reloadWindow") in the fake editor must
    // do what a real window reload does: the host's task stack is gone (the
    // host restarted with the window) and this extension deactivates and
    // activates fresh — that activation is what runs restoreInflight and the
    // v0.7.0 auto-resume. A flag alone would never resume anything. The
    // teardown/restart runs OUTSIDE the doorbell's tick (a real reload kills
    // the extension host between ticks, never mid-tick; deactivating inside
    // the tick would tear the doorbell's own state out from under it).
    current.fakeVscode.commands.executeCommand = async (cmd: string) => {
      if (cmd !== "workbench.action.reloadWindow") return;
      reloaded = true;
      setTimeout(async () => {
        zoo.stack = []; // the host restarted with the window: task-1 is gone
        try { ext.deactivate(); } catch {}
        delete require.cache[require.resolve(extPath)];
        ext2 = require(extPath);
        await ext2.activate({ subscriptions: [] });
      }, 0).unref?.();
    };
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "long task");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // The worker's task blocks on an approval prompt (as in #88).
      zoo.ask("task-1", "tool", "Run shell command: npm test");
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "approval-zoo.json")));
      // The lead reloads the seat's window.
      mb.reloadSeat(ws, "claude", "zoo", "the new release's decide can answer the waiting prompt");
      await until(() => reloaded, 10000);
      assert.ok(reloaded, "the doorbell reloaded its own window on the lead's request");
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "reload-zoo.json")), "the instruction was consumed");
      // v0.7.0 auto-resume: the doorbell re-attaches and the requester is told.
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "resumed"), 10000);
      assert.ok(true, "the task resumed after the reload (journal summary + new task)");
      // The request was not dropped: it is still the seat's in-flight request.
      const inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      assert.strictEqual(inflight.msgId, req.id, "the in-flight request survives the reload");
    } finally {
      try { ext2?.deactivate(); } catch {} // the reloaded life must not leak timers either
      ext.deactivate();
    }
  });
});
