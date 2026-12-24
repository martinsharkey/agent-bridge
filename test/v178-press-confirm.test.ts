// #178: a press is only a claim. The doorbell can call
// pressPrimaryButton/pressSecondaryButton and the host reports success while
// the prompt was never answered (#115, seen live), so the approval-decided
// note must not say the decision took effect until something settles: a newer
// non-ask message with ts > askTs, lastAsk.answered, or taskActive. This file
// tests the three fixes the lead approved:
//   1. after the press the doorbell watches up to
//      AGENT_BRIDGE_PRESS_CONFIRM_MS (default 10 s) for that settle; on
//      settle it sends approval-decided "press confirmed", otherwise it sends
//      "PRESS NOT CONFIRMED" to the decider AND the requester, and keeps
//      pendingApproval and its hash so the lead can decide again;
//   2. an interrupt settles a pending decision file at once: the file is
//      removed and the decider gets "DECISION NOT APPLIED: the task was
//      interrupted"; the stale approvalFile is removed too;
//   3. an interrupt while a prompt was pending says in the INTERRUPTED reply
//      that a <kind> prompt may still be open in the panel.
// approveCurrentAsk is NOT in scope (#178 report note).
// Fake-host harness following test/v189-decide-notapplied.test.ts.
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

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  cancelCalls: string[] = [];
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
  cancelCurrentTask() { this.cancelCalls.push(this.stack[0]); }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v178-");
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

describe("agent-bridge #178: a press is confirmed before it is reported as decided", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  const savedConfirm = process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "500";
    // A short confirm window through the env, so the not-confirmed case fits
    // the per-test timeout (the lead's instruction).
    process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS = "1200";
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
    if (savedConfirm === undefined) delete process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS; else process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS = savedConfirm;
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
  const approvalFile = (h: any) => path.join(h.ws, ".agent-bridge", "approval-zoo.json");
  const decisionFile = (h: any) => path.join(h.ws, ".agent-bridge", "decision-zoo.json");

  it("a press with no settle in the window: PRESS NOT CONFIRMED to the decider and the requester, and pendingApproval is kept", { timeout: 30000 }, async () => {
    // The requester (bob) and the decider (claude, the lead) are distinct, so
    // the test proves the note reaches BOTH, not one seat twice.
    const h = await start({ lead: "claude" });
    try {
      const req = h.mb.sendMessage(h.ws, "bob", "zoo", "run the suite");
      await until(() => h.zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
      h.zoo.ask("task-1", "command", "npm test");
      // v0.7.15 A6: the lead gets their own alert when the issuer (bob) is not
      // the lead, so count the lead's alerts, not every alert.
      await until(() => msg(h, "zoo-approval").filter((m: any) => m.to === "claude").length === 1, 30000);
      const hash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, `the decision applies: ${r.result}`);
      await until(() => h.zoo.primaryPresses === 1);
      // Nothing settles the ask: no newer message, no taskActive. The press
      // reported success but the host shows no sign the prompt was answered.
      // Wait out the confirm window (1200 ms here) and let the ticks run.
      await sleep(2500);
      const decided = msg(h, "approval-decided");
      assert.ok(decided.length >= 1, `an approval-decided note is sent (got ${decided.length})`);
      const notConfirmed = decided.filter((m: any) => /PRESS NOT CONFIRMED/.test(m.body));
      assert.strictEqual(notConfirmed.length, 2, `the decider and the requester each get the PRESS NOT CONFIRMED note (got ${notConfirmed.length}: ${decided.map((m: any) => `${m.to}: ${m.body.slice(0, 60)}`).join(" | ")})`);
      assert.ok(notConfirmed.some((m: any) => m.to === "claude"), "the decider is told");
      for (const m of notConfirmed) {
        assert.match(m.body, /shows no sign the prompt was answered/i, `the note says the host shows no sign the prompt was answered: ${m.body}`);
        assert.ok(!/because|reason was/i.test(m.body), "the note does not claim to know why");
      }
      // A second alert must not follow the press either: the press itself is
      // the response, and the NOT CONFIRMED note carries the news.
      await sleep(1500);
      assert.strictEqual(msg(h, "zoo-approval").filter((m: any) => m.to === "claude").length, 1, "no second approval alert to the lead after the press");
      // pendingApproval is kept, with its hash, so the lead can decide again.
      assert.ok(fs.existsSync(approvalFile(h)), "the approval record (pendingApproval) is kept");
      const rec = JSON.parse(fs.readFileSync(approvalFile(h), "utf8"));
      assert.strictEqual(rec.requestId, req.id, "the record still names the request");
      assert.strictEqual(rec.text, "command:npm test", "the record still carries the same prompt");
      assert.strictEqual(sha256(rec.text), hash, "the record's hash is unchanged, so the same hash can decide again");
    } finally { h.ext.deactivate(); }
  });

  it("a press followed by a newer message: press confirmed", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      await sleep(100); // let the ask's ts settle into the past
      // The pressed command's output arrives with a ts strictly newer than
      // the ask's: the host really moved past the prompt.
      h.zoo.say("task-1", "command_output", "…output of npm test…", Date.now() + 5);
      await until(() => msg(h, "approval-decided").some((m: any) => /press confirmed/i.test(m.body)), 8000);
      const confirmed = msg(h, "approval-decided").filter((m: any) => /press confirmed/i.test(m.body));
      assert.ok(confirmed.length >= 1, "a press confirmed note is sent");
      assert.ok(!msg(h, "approval-decided").some((m: any) => /PRESS NOT CONFIRMED/.test(m.body)), "no PRESS NOT CONFIRMED follows a settled press");
    } finally { h.ext.deactivate(); }
  });

  it("an interrupt with a decision file present: NOT APPLIED to the decider at once, and the file is removed", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256("command:npm test");
      // The decision is queued but the doorbell has not consumed it yet:
      // write it straight to the decision file, as the mailbox does.
      fs.writeFileSync(decisionFile(h), JSON.stringify({ requestId: req.id, decision: "approve", hash, by: "claude" }));
      // The lead interrupts before the next tick applies the decision.
      const r = h.mb.interruptSeat(h.ws, "claude", "zoo", "stop the work");
      assert.strictEqual(r.applied, true);
      // The interrupt settles the pending decision at once: the decider is
      // told NOT APPLIED and the file is gone.
      await until(() => !fs.existsSync(decisionFile(h)), 8000);
      const notes = msg(h, "decision-not-applied");
      assert.ok(notes.length >= 1, `the decider gets a NOT APPLIED note (got ${notes.length})`);
      const note = notes.find((m: any) => /interrupted/i.test(m.body));
      assert.ok(note, `a note names the interrupt: ${notes.map((n: any) => n.body.slice(0, 80)).join(" | ")}`);
      assert.strictEqual(note.to, "claude", "the note goes to the decider");
      assert.match(note.body, /DECISION NOT APPLIED: the task was interrupted/, `the wording the lead chose: ${note.body}`);
      // Nothing is pressed for the interrupted decision.
      await sleep(1500);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed for a decision the interrupt settled away");
      // The stale approvalFile is removed too.
      await until(() => !fs.existsSync(approvalFile(h)), 8000);
    } finally { h.ext.deactivate(); }
  });

  it("an interrupt with a pending prompt: the INTERRUPTED reply says a <kind> prompt may still be open", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => fs.existsSync(approvalFile(h)), 8000);
      const r = h.mb.interruptSeat(h.ws, "claude", "zoo", "stop the work");
      assert.strictEqual(r.applied, true);
      await until(() => h.mb.transcript(h.ws, 500).some((m: any) => m.replyTo === req.id), 10000);
      const reply = h.mb.transcript(h.ws, 500).find((m: any) => m.replyTo === req.id);
      assert.match(reply.body, /INTERRUPTED by claude: stop the work/, "the reply is the INTERRUPTED reply");
      assert.match(reply.body, /a command prompt may still be open in the panel/, `the reply mentions the open prompt and only that: ${reply.body}`);
      assert.ok(!/taskActive|status/.test(reply.body.slice(reply.body.indexOf("may still be open"))), "no new status plumbing in the note");
    } finally { h.ext.deactivate(); }
  });
});
