// Issue #97: the doorbell misses Zoo's approval ask — the "not captured"
// alert fires and decide answers NOT APPLIED. Recorded live patterns
// (2026-11-01). Fixes under test (v0.7.7, replacing the 6a3d875 time window):
//   1. while a tracked task waits with no pendingApproval, the doorbell
//      re-reads the task's ui messages through the host API
//      (getTaskUiMessages / getTaskMessages, feature-detected) and records an
//      approval-kind ask as the last message — the alert then carries the
//      approvalHash and decide applies. NOTE (checked 2026-11-01): the
//      installed Zoo 3.93 extension exposes NEITHER method, so FakeZoo here
//      deliberately has NEITHER too — the recapture path is tested as absent,
//      as on real Zoo 3.93 (see the first test below);
//   2. an approval-kind ask is recorded even while its text is still
//      streaming (partial: true) — the old code ignored partials entirely;
//   3. a message clears a pending approval ONLY if it is NOT an ask and its
//      ts is greater than the ask's ts (Zoo ui messages carry a ts: observed
//      3.91 bundle, corpora/vendor/zoo-code/observed/
//      delegation-events-3.91.md). Partial output that STARTS after the ask
//      (the auto-approved command's own output, #29) clears it; partials of
//      a message that started BEFORE the ask carry an older ts and never
//      clear it (seen live 20:52).
// A non-approval ask (followup) in the ui log records nothing.
// Fake-host harness following test/v066-approve.test.ts.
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
  // NOTE: NO getTaskUiMessages / getTaskMessages here. The installed Zoo 3.93
  // extension (dist/extension.js, checked 2026-11-01) exposes neither, so the
  // fake is honest about real Zoo 3.93: the doorbell's recapture path must
  // find no such method and never run. A ui-log field is kept only for tests
  // that assert the doorbell ignores a log it cannot read.
  uiLog: Array<{ taskId: string; message: any }> = [];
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
  // (observed 3.91 bundle, corpora/vendor/zoo-code/observed/
  // delegation-events-3.91.md). The helpers default ts to Date.now(); the
  // older-message tests pass an explicit older ts.
  say(taskId: string, say: string, text: string, partial = false, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, partial, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
  /** An ask that reaches ONLY the task's ui log — no message event. The recorded live failure (#97). */
  uiAsk(taskId: string, ask: string, text = "") { this.uiLog.push({ taskId, message: { type: "ask", ask, text } }); }
  /** A say that reaches ONLY the task's ui log. */
  uiSay(taskId: string, say: string, text: string) { this.uiLog.push({ taskId, message: { type: "say", say, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-v097-");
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
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

// #97 follow-up (seen live, 2026-11-01 20:52): the press itself left
// waitingSince set, so the approval-notify tick fired a "not captured" alert
// within milliseconds of every press. And Zoo kept streaming PARTIAL updates
// of a message that started BEFORE the ask; the partial branch cleared
// pendingApproval on each one (with the 6a3d875 window expired), so the ask
// was journaled "blocked" twice and then lost — no approval-zoo.json, decide
// could not apply. Fixes under test:
//   4. the press clears waitingSince (no "not captured" alert right after a
//      press);
//   5. a message clears a pending approval ONLY if it is NOT an ask and its
//      ts is greater than the ask's ts — partial or not (partial output that
//      starts after the ask clears; partials of a message that started
//      before the ask never do). taskActive still clears;
//   6. the lease note is sent at most ONCE per pending wait — stallNotified
//      is reset only when the wait is cleared, replaced by a different ask,
//      or the step really advances with no approval pending.
describe("agent-bridge v0.7.7 #97: recapture a missed approval ask", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "500"; // short grace for tests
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
    current = setup();
    if (policy) {
      fs.mkdirSync(path.join(current.ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(path.join(current.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    if (ext._ownerNotified) ext._ownerNotified.clear();
    await ext.activate({ subscriptions: [] });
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
  const approvalFile = (h: any) => path.join(h.ws, ".agent-bridge", "approval-zoo.json");

  it("on real Zoo 3.93 (no ui-message reader on the API), an ask present only in the ui log is NOT recaptured: the alert names the last text and decide answers NOT APPLIED", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      // The task waits on an ask whose message event never reached the
      // doorbell — it is only in the task's own ui log. FakeZoo (like the
      // installed Zoo 3.93, checked 2026-11-01) exposes no ui-message reader,
      // so the recapture path cannot run. The not-captured alert is the
      // honest outcome; decide must not press anything.
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.uiAsk("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      const alert = alerts(h)[0];
      assert.ok(!alert.approvalHash, "the not-captured alert carries no approvalHash");
      assert.match(alert.body, /not captured/i);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, false, "the decision cannot apply: the ask was never recorded");
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed");
    } finally { h.ext.deactivate(); }
  });

  it("(e.i) an ask, then partial updates of an EARLIER text message carrying an older ts: the ask stays recorded and decide applies", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      // The reasoning/text message that started BEFORE the ask keeps
      // streaming partial updates after the ask was recorded — the recorded
      // live failure (20:52): each partial wiped the ask on the old code.
      h.zoo.emit("taskInteractive", "task-1");
      const oldTs = Date.now() - 10_000; // the earlier message's own ts
      h.zoo.ask("task-1", "command", "npm test");
      h.zoo.say("task-1", "text", "…reasoning, chunk 1…", true, oldTs);
      h.zoo.say("task-1", "text", "…reasoning, chunk 2…", true, oldTs);
      h.zoo.say("task-1", "text", "…reasoning, chunk 3…", true, oldTs);
      // Partial, non-ask, older ts: the ask must stay recorded. until()
      // resolves undefined when the condition is met, so the alert must be
      // read AFTER the await.
      await until(() => alerts(h).some((m: any) => m.approvalHash), 15000);
      const alert = alerts(h).find((m: any) => m.approvalHash);
      assert.strictEqual(alert.approvalHash, sha256("command:npm test"), "the alert carries the sha256 of the recorded kind:detail");
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.text, "command:npm test");
      assert.strictEqual(rec.requestId, req.id);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, `the decision applies: ${JSON.stringify(r)}`);
      await until(() => h.zoo.primaryPresses === 1);
    } finally { h.ext.deactivate(); }
  });

  it("(e.ii) an ask, then a non-partial say with a NEWER ts (auto-approved): cleared, and no alerts follow", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", lease: { stepMinutes: 30, approvalMinutes: 0.05 } }); // 3 s approval lease
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      // The pressed command runs; the task waits on the NEXT ask, which the
      // host approves ITSELF (an auto-approval: no taskActive fires). The
      // ask arrives as a partial message and is recorded.
      h.zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "command", text: "git commit -m x", partial: true, ts: Date.now() } });
      h.zoo.emit("taskInteractive", "task-1");
      const newHash = sha256("command:git commit -m x");
      await until(() => {
        try { return JSON.parse(fs.readFileSync(approvalFile(h), "utf8")).text === "command:git commit -m x"; } catch { return false; }
      }, 5000);
      // The host answers its own ask; its output then arrives non-partial
      // with a ts NEWER than the ask's: the record must clear. On the old
      // code the 6a3d875 window expired and re-exposed the partial wipe; on
      // the older code still, the guard held the record forever.
      await sleep(100); // let the ask's ts settle into the past
      h.zoo.say("task-1", "command_output", "…output of git commit…", false, Date.now() + 5); // strictly newer
      await until(() => !fs.existsSync(approvalFile(h)), 5000);
      // Let several lease ticks pass (3 s approval lease, many messages):
      // no approval alert for the cleared ask, and at most one lease note.
      for (let i = 0; i < 5; i++) {
        h.zoo.say("task-1", "text", `progress ${i}`);
        await sleep(700);
      }
      assert.ok(!alerts(h).some((m: any) => m.approvalHash === newHash), "no approval alert follows for the self-approved ask");
      assert.ok(leaseNotes(h).length === 0, `no lease note follows either (got ${leaseNotes(h).length})`);
    } finally { h.ext.deactivate(); }
  });

  it("(e.iii) no \"not captured\" alert within 2 s after a press, even with the wait long past the grace (the press clears waitingSince)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      // Real Zoo signals the wait (taskInteractive) before the ask; that is
      // what sets waitingSince, which the old press left in place.
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      // Let the wait run WELL past the short grace (500 ms here): the
      // approval alert fires first, so waitingSince is far in the past by
      // the time of the press. On the old code (6a3d875) the press left
      // waitingSince set and reset approvalNotified, so the very next tick
      // fired a "not captured" alert (seen live 20:52:33-20:53:03). Only
      // the press clearing waitingSince keeps this quiet.
      await until(() => alerts(h).length === 1, 15000);
      await sleep(1500); // the grace is long elapsed; waitingSince is well in the past
      const before = alerts(h).length;
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      await sleep(2000);
      const after = alerts(h).length;
      assert.strictEqual(after, before, `no new alert after the press (had ${before}, got ${after})`);
    } finally { h.ext.deactivate(); }
  });

  it("an approval ask delivered only as a partial message is recorded (previously ignored)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "command", text: "npm run build", partial: true } });
      await until(() => fs.existsSync(approvalFile(h)), 5000);
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.text, "command:npm run build");
    } finally { h.ext.deactivate(); }
  });

  it("a non-approval ask (followup) in the ui log records nothing; decide answers NOT APPLIED", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "ask me something");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.uiSay("task-1", "text", "thinking");
      h.zoo.uiAsk("task-1", "followup", "what now?");
      await sleep(1500); // past the 500 ms grace
      assert.ok(!fs.existsSync(approvalFile(h)), "no pending approval is recorded for a followup ask");
      const alert = alerts(h)[0];
      if (alert) {
        assert.ok(!alert.approvalHash, "the not-captured alert carries no approvalHash");
        assert.match(alert.body, /not captured/i);
      }
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("followup:what now?"), "try");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /NOT APPLIED/);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed");
    } finally { h.ext.deactivate(); }
  });

  // #97 follow-up: lease approvalMinutes comes from the fixture policy.
  const leaseNotes = (h: any) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === "zoo-lease" && m.to === "claude");

  it("(e.iv, the press race) after a press, late NON-PARTIAL output of the PRESSED command still keeps the newer ask recorded after it", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => alerts(h).length === 1, 15000);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm test"), "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      // The pressed command's message STARTED before the new ask, so its
      // ts is older than the ask's even though it arrives later (the
      // recorded live race). It must not wipe the newer ask — no matter how
      // much time has passed since the press (the 6a3d875 time window is
      // gone; the ask's own ts decides).
      const askTs = Date.now();
      h.zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "command", text: "git commit -m x", partial: true, ts: askTs } });
      h.zoo.emit("taskInteractive", "task-1");
      await sleep(1200); // well past the old 700 ms window
      h.zoo.say("task-1", "command_output", "…late output of npm test…", false, askTs - 5000); // non-partial, older ts
      const newHash = sha256("command:git commit -m x");
      await until(() => alerts(h).some((m: any) => m.approvalHash === newHash), 15000);
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.text, "command:git commit -m x", "the newer ask is still recorded after the late older-ts output");
      const r2 = h.mb.decideApproval(h.ws, "claude", req.id, "approve", newHash, "next one");
      assert.strictEqual(r2.applied, true, `the second decision applies: ${JSON.stringify(r2)}`);
      await until(() => h.zoo.primaryPresses === 2);
    } finally { h.ext.deactivate(); }
  });

  it("with a pending approval and many messages, at most ONE lease note is sent (#97 follow-up: twelve in 90 s, live)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", lease: { stepMinutes: 30, approvalMinutes: 0.05 } }); // 3 s approval lease
    try {
      await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      // No one ever answers the ask; the host then re-delivers the SAME ask
      // many times (it re-emits its waiting prompt); each re-record keeps
      // the wait pending. On the old code EVERY message reset
      // stallNotified, so the next tick re-sent the lease note — twelve in
      // 90 s, live.
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => fs.existsSync(approvalFile(h)), 15000);
      await sleep(3500); // past the 3 s approval lease: the one note fires
      for (let i = 0; i < 8; i++) {
        h.zoo.ask("task-1", "command", "npm test"); // same ask, re-recorded
        await sleep(700);
      }
      const notes = leaseNotes(h);
      assert.ok(notes.length <= 1, `at most one lease note per pending wait (got ${notes.length})`);
      if (notes.length === 1) assert.match(notes[0].body, /still waiting for a human approval/);
      assert.ok(fs.existsSync(approvalFile(h)), "the wait is still pending throughout");
    } finally { h.ext.deactivate(); }
  });
});
