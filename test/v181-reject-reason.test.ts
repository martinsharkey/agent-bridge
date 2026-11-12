// #181: a rejection's reason reaches the worker. Observed Zoo 3.97
// (corpora/vendor/zoo-code/observed/ask-text-answer-3.97.md): while a tool,
// command or use_mcp_server ask is waiting, the public API member
// api.sendMessage(text) answers it as messageResponse, and the model gets
// {"status":"denied","feedback":text} followed by a say "user_feedback"
// message. For browser_action_launch the text is dropped (it is not in the
// webview's askResponse switch), so the plain No button stays there.
// Fix under test: a REJECT with a non-empty reason, on a still-matching
// tool/command/use_mcp_server prompt, calls api.sendMessage(reason) instead of
// pressSecondaryButton(); the approval-decided note says the reason was
// delivered to the worker, or — when it was not (browser_action_launch, no
// reason, no sendMessage on the api) — says so and names interrupt as the way
// to redirect. Fake-host harness following test/v180-command-output-ask.test.ts.
//
// #194: the reason reaches the worker IN FULL. decideApproval used to save
// reason.slice(0, 500) in the decision file, and the doorbell delivers that
// saved copy, so a ~590-character reason reached the worker cut off with no
// sign anything was missing. The decision file now keeps the reason up to a
// generous cap (4,000); over the cap the delivered text ends with a plain
// marker and the decide result says it was cut. The audit and journal stay at
// 500.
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
  primaryPresses = 0;
  secondaryPresses = 0;
  sentTexts: string[] = [];
  async startNewTask({ text }: { text: string }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage(text: string) { this.sentTexts.push(text); }
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

// Notifications shown by the fake editor (owner notifications, #55).
let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v181-");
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
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.97.100757" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("agent-bridge #181: a rejection's reason reaches the worker", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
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

  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  it("a reject with a reason on a waiting command ask: sendMessage carries exactly the reason, no button is pressed, the note says it was delivered", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, "the lockfile is dirty, do not run it");
      assert.strictEqual(r.applied, true, `the rejection applies: ${r.result}`);
      await until(() => h.zoo.sentTexts.length === 1, 8000);
      assert.strictEqual(h.zoo.sentTexts[0], "the lockfile is dirty, do not run it", "sendMessage is called with exactly the reason");
      assert.strictEqual(h.zoo.secondaryPresses, 0, "no secondary button press: the text IS the answer");
      assert.strictEqual(h.zoo.primaryPresses, 0);
      // The approval-decided note (sent when the press-confirm watch settles —
      // the user_feedback message that follows a text answer settles it) says
      // the reason was delivered to the worker as the rejection's feedback.
      h.zoo.say("task-1", "user_feedback", "the lockfile is dirty, do not run it", Date.now() + 5);
      await until(() => msg(h, "approval-decided").some((m: any) => /delivered to the worker/.test(m.body)), 8000);
      const delivered = msg(h, "approval-decided").find((m: any) => /delivered to the worker/.test(m.body));
      assert.match(delivered.body, /reason (was )?delivered to the worker as the rejection's feedback/i, `the note says the reason was delivered: ${delivered.body}`);
      assert.ok(!/NOT delivered/.test(delivered.body), "no mixed claim");
    } finally { h.ext.deactivate(); }
  });

  it("a reject with no reason: the secondary button is pressed and the note does not claim delivery", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, "");
      assert.strictEqual(r.applied, true, `the rejection applies: ${r.result}`);
      await until(() => h.zoo.secondaryPresses === 1, 8000);
      assert.strictEqual(h.zoo.sentTexts.length, 0, "no text is sent when no reason was given");
      h.zoo.say("task-1", "command_output", "…", Date.now() + 5);
      await until(() => msg(h, "approval-decided").some((m: any) => /press confirmed|PRESS NOT CONFIRMED/.test(m.body)), 8000);
      const decided = msg(h, "approval-decided").filter((m: any) => /press confirmed|PRESS NOT CONFIRMED/.test(m.body));
      for (const m of decided) {
        assert.ok(!/delivered to the worker/.test(m.body), `no delivery claim without a reason: ${m.body}`);
      }
      assert.ok(decided.some((m: any) => /no reason was given/i.test(m.body)), `the note says no reason was given: ${decided.map((m: any) => m.body).join(" | ")}`);
    } finally { h.ext.deactivate(); }
  });

  it("a reject with a reason on browser_action_launch: the secondary button is pressed and the note says the reason was NOT delivered and names interrupt", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "browse the page");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "browser_action_launch", "open https://example.invalid");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("browser_action_launch:open https://example.invalid");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, "never browse live sites");
      assert.strictEqual(r.applied, true, `the rejection applies: ${r.result}`);
      await until(() => h.zoo.secondaryPresses === 1, 8000);
      assert.strictEqual(h.zoo.sentTexts.length, 0, "no text is sent for browser_action_launch (the host drops it)");
      h.zoo.say("task-1", "command_output", "…", Date.now() + 5);
      await until(() => msg(h, "approval-decided").some((m: any) => /NOT delivered/.test(m.body)), 8000);
      const note = msg(h, "approval-decided").find((m: any) => /NOT delivered/.test(m.body));
      assert.match(note.body, /NOT delivered to the worker/i, `the note says the reason was not delivered: ${note.body}`);
      assert.match(note.body, /interrupt/i, `the note names interrupt as the way to redirect: ${note.body}`);
    } finally { h.ext.deactivate(); }
  });

  it("an approve with a reason still presses the primary button", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, `the approval applies: ${r.result}`);
      await until(() => h.zoo.primaryPresses === 1, 8000);
      assert.strictEqual(h.zoo.sentTexts.length, 0, "an approve never sends text");
      assert.strictEqual(h.zoo.secondaryPresses, 0);
    } finally { h.ext.deactivate(); }
  });

  it("a stale hash: NOT APPLIED, and sendMessage is never called", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm run old");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      h.zoo.ask("task-1", "command", "npm run new");
      await sleep(200);
      const staleHash = sha256("command:npm run old");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", staleHash, "not this one");
      assert.strictEqual(r.applied, false);
      await until(() => msg(h, "decision-not-applied").length === 1, 8000);
      await sleep(600);
      assert.strictEqual(h.zoo.sentTexts.length, 0, "no text is sent for a stale hash");
      assert.strictEqual(h.zoo.secondaryPresses, 0, "nothing is pressed for a stale hash");
    } finally { h.ext.deactivate(); }
  });
});

// #194: the reason reaches the worker in full. Before the fix the decision
// file saved reason.slice(0, 500) and the doorbell delivered that copy, so
// every reason over 500 characters reached the worker silently cut. Now the
// decision file keeps the reason up to DECISION_REASON_CAP (4,000); over the
// cap the delivered text ends with a plain marker naming the cap, and the
// decide result says the reason was cut. Same fake-host harness as above.
describe("agent-bridge #194: the rejection reason reaches the worker in full", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-194-"), "bridge-home");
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

  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  it("a 1,200-character reject reason on a waiting command ask: sendMessage receives all 1,200 characters", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("command:npm test");
      // 1,200 characters, past the old 500 cut and well under the 4,000 cap.
      const reason = `point one: the lockfile is dirty. `.repeat(40).slice(0, 1200);
      assert.strictEqual(reason.length, 1200);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, reason);
      assert.strictEqual(r.applied, true, `the rejection applies: ${r.result}`);
      await until(() => h.zoo.sentTexts.length === 1, 8000);
      assert.strictEqual(h.zoo.sentTexts[0], reason, `sendMessage receives the whole reason (${h.zoo.sentTexts[0].length} of ${reason.length} characters)`);
      assert.ok(!/\[reason cut/.test(h.zoo.sentTexts[0]), "no cut marker below the cap");
      assert.strictEqual(h.zoo.secondaryPresses, 0, "no secondary button press: the text IS the answer");
      // The settle note quotes the reason back; it too must carry it whole.
      h.zoo.say("task-1", "user_feedback", reason, Date.now() + 5);
      await until(() => msg(h, "approval-decided").some((m: any) => /delivered to the worker/.test(m.body)), 8000);
      const delivered = msg(h, "approval-decided").find((m: any) => /delivered to the worker/.test(m.body));
      assert.ok(delivered.body.includes(reason), `the approval-decided note carries the whole reason: ${delivered.body.slice(0, 200)}…`);
    } finally { h.ext.deactivate(); }
  });

  it("a reason over the cap is delivered cut, ends with the cut marker, and the decide result says it was cut", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.emit("taskInteractive", "task-1");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 15000);
      const hash = sha256("command:npm test");
      const cap = 4000;
      const reason = "x".repeat(cap + 250);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, reason);
      assert.strictEqual(r.applied, true, `the rejection applies: ${r.result}`);
      assert.match(r.result, /\[reason cut at 4000 characters\]/, `the decide result says the reason was cut: ${r.result}`);
      await until(() => h.zoo.sentTexts.length === 1, 8000);
      const sent = h.zoo.sentTexts[0];
      assert.ok(sent.length <= cap + 100, `the delivered reason is at most the cap plus the marker (got ${sent.length})`);
      assert.ok(sent.endsWith(`[reason cut at ${cap} characters]`), `the delivered reason ends with the cut marker: …${sent.slice(-60)}`);
      assert.ok(sent.startsWith("x".repeat(100)), "the delivered reason starts with the reason's text");
      assert.strictEqual(h.zoo.secondaryPresses, 0, "no secondary button press: the text IS the answer");
      assert.strictEqual(h.zoo.primaryPresses, 0);
    } finally { h.ext.deactivate(); }
  });
});
