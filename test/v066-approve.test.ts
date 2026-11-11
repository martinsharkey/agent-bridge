// v0.6.6 brief: the lead approves a worker's waiting prompt through the
// bridge (MCP `decide` + CLI `agent-bridge decide` + doorbell button press,
// guarded by an approval hash), commands on the policy's owner-only list are
// never pressed (none by default), and a
// stalled request gets one `possibly stuck` lease message.
// Fake-host harness following test/v065-doorbell.test.ts.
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
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const cli = path.join(root, "cli", "agent-bridge.mjs");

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
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  // v0.6.6: the API members the doorbell presses (Zoo 3.93 read log,
  // corpora/vendor/zoo-code/observed/approve-buttons-3.93.md).
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  // Zoo ui messages carry a ts (epoch ms) set when the message is created
  // (observed Zoo 3.91 bundle, corpora/vendor/zoo-code/observed/
  // delegation-events-3.91.md). The "moved on" say in the changed-prompt
  // test uses it: the doorbell's #97 rule keeps a pending approval only
  // when a clearing message's ts is older than the ask's (or it has none).
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

// Notifications shown by the fake editor (owner notifications, #55).
let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v066-");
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

const waitMs = (env: string, dflt: number) => Number(process.env[env] || dflt);
const STEP_MS = () => waitMs("AGENT_BRIDGE_TEST_LEASE_STEP_MS", 30);
const APPROVAL_MS = () => waitMs("AGENT_BRIDGE_TEST_LEASE_APPROVAL_MS", 30);

describe("agent-bridge v0.6.6: lead approves a waiting prompt through the bridge", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    // Short approval alert (default 20 s) so the whole file stays inside the
    // per-file test timeout on Node 20, where these tests run serially.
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

  const auditLines = (ws: string) => {
    try { return fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  const journalLines = (ws: string) => {
    try { return fs.readFileSync(path.join(ws, ".agent-bridge", "journal", "zoo.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  it("decide with a matching hash presses the primary button once, journals and audits it", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      const exact = "npm test";
      h.zoo.ask("task-1", "command", exact);
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const alert = msg(h, "zoo-approval")[0];
      const hash = sha256(`command:${exact}`);
      assert.strictEqual(alert.approvalHash, hash, "the alert carries the sha256 of kind:detail");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, `the decision applies: ${JSON.stringify(r)}`);
      await until(() => h.zoo.primaryPresses === 1);
      assert.strictEqual(h.zoo.secondaryPresses, 0, "reject is never pressed on approve");
      assert.strictEqual(h.zoo.primaryPresses, 1, "exactly one press, not one per tick");
      const audit = auditLines(h.ws).filter((e: any) => e.event === "approval-decided");
      assert.strictEqual(audit.length, 1, "the decision is audited");
      assert.strictEqual(audit[0].seat, "claude");
      assert.strictEqual(audit[0].decision, "approve");
      assert.strictEqual(audit[0].approvalHash, hash);
      const j = journalLines(h.ws).filter((e: any) => e.kind === "decision");
      assert.ok(j.length >= 1, "the decision is journaled");
      assert.match(String(j[j.length - 1].text), /approve/i, `journal text names the decision: ${j[j.length - 1].text}`);
    } finally { h.ext.deactivate(); }
  });

  it("decide reject with no reason presses the secondary button", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      const exact = "npm test";
      h.zoo.ask("task-1", "command", exact);
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256(`command:${exact}`);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, "");
      assert.strictEqual(r.applied, true);
      await until(() => h.zoo.secondaryPresses === 1);
      assert.strictEqual(h.zoo.primaryPresses, 0, "approve is never pressed on reject");
    } finally { h.ext.deactivate(); }
  });
  // #181: since v0.7.11 a reject WITH a reason on a tool/command/
  // use_mcp_server ask answers the ask with the text (test/v181) instead of
  // pressing; the plain-button path above keeps its coverage with no reason.

  it("a changed prompt gives NOT APPLIED and nothing is pressed", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      // The prompt changed before the lead decided.
      h.zoo.ask("task-1", "command", "npm run danger");
      await sleep(200);
      const staleHash = sha256("command:npm test");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", staleHash, "go ahead");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /NOT APPLIED/);
      await sleep(300);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed on a stale hash");
      // A gone prompt is NOT APPLIED too.
      h.zoo.emit("message", { taskId: "task-1", message: { type: "say", say: "text", text: "moved on", ts: Date.now() } });
      await sleep(200);
      const r2 = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:npm run danger"), "");
      assert.strictEqual(r2.applied, false);
      assert.match(r2.result, /NOT APPLIED/);
    } finally { h.ext.deactivate(); }
  });

  it("a non-lead, non-issuer seat is refused and audited", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "npm test");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256("command:npm test");
      assert.throws(() => h.mb.decideApproval(h.ws, "bob", req.id, "approve", hash, "me too"), /only the request's issuer|the policy lead/, "a third seat cannot decide");
      await sleep(300);
      assert.strictEqual(h.zoo.primaryPresses, 0, "nothing is pressed on a refusal");
      const refused = auditLines(h.ws).filter((e: any) => e.event === "approval-decide-refused");
      assert.strictEqual(refused.length, 1, "the refusal is audited");
      assert.strictEqual(refused[0].seat, "bob");
    } finally { h.ext.deactivate(); }
  });

  it("with no owner-only list the lead may approve any command, git push included (owner, 2026-10-30)", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "git push origin main");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:git push origin main"), "on the agreed backlog");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      assert.ok(!shown.some((s) => /owner-only/.test(s.text)), "no owner-only notice without a list");
    } finally { h.ext.deactivate(); }
  });

  it("a command on the policy's owner-only list is refused and the owner is notified", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", approvals: { ownerOnly: ["git push", "--no-verify"] } });
    try {
      const req = await arrive(h, "run the suite");
      h.zoo.ask("task-1", "command", "git push origin main");
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256("command:git push origin main");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "push it");
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /REFUSED: owner-only/);
      await sleep(300);
      assert.strictEqual(h.zoo.primaryPresses, 0, "an owner-only command is never pressed");
      const owner = shown.find((s) => /owner-only/.test(s.text));
      assert.ok(owner, "the owner notification is sent");
      const refused = auditLines(h.ws).filter((e: any) => e.event === "approval-decide-refused");
      assert.ok(refused.some((e: any) => String(e.reason || "").includes("owner-only")), "the refusal is audited");
      // A listed flag is owner-only anywhere in the command.
      h.zoo.ask("task-1", "command", "git commit -m x --no-verify");
      await sleep(200);
      const r2 = h.mb.decideApproval(h.ws, "claude", req.id, "approve", sha256("command:git commit -m x --no-verify"), "ship it");
      assert.strictEqual(r2.applied, false);
      assert.match(r2.result, /REFUSED: owner-only/);
    } finally { h.ext.deactivate(); }
  });

  it("the lease: one 'possibly stuck' message after a step stall, not repeated", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", lease: { stepMinutes: STEP_MS() / 60000, approvalMinutes: APPROVAL_MS() / 60000 } });
    try {
      await arrive(h, "long quiet task");
      // Busy with no new step and no approval wait: one lease message after N.
      await until(() => msg(h, "zoo-lease").length === 1, 15000);
      await sleep(400);
      assert.strictEqual(msg(h, "zoo-lease").length, 1, "the lease message is sent once per stall");
      // Progress resumes: the next stall may tell the requester again.
      h.zoo.say("task-1", "text", "working on it");
      await sleep(300);
      await until(() => msg(h, "zoo-lease").length === 2, 15000);
      await sleep(400);
      assert.strictEqual(msg(h, "zoo-lease").length, 2, "still one per stall after progress");
      const one = msg(h, "zoo-lease")[0];
      assert.match(one.body, /possibly stuck/, `the body says possibly stuck: ${one.body.slice(0, 120)}`);
    } finally { h.ext.deactivate(); }
  });

  it("the lease: an approval-wait older than approvalMinutes also sends one 'possibly stuck'", { timeout: 30000 }, async () => {
    const h = await start({ lead: "claude", lease: { stepMinutes: STEP_MS() / 60000, approvalMinutes: APPROVAL_MS() / 60000 } });
    try {
      await arrive(h, "waiting task");
      h.zoo.ask("task-1", "command", "npm test");
      // The approval alert (20 s or the test's shorter wait) and then the lease.
      await until(() => msg(h, "zoo-lease").length === 1, 30000);
      await sleep(400);
      assert.strictEqual(msg(h, "zoo-lease").length, 1, "one lease message for the approval-wait stall");
    } finally { h.ext.deactivate(); }
  });

  it("the lease defaults are N=30 and M=10 minutes", { timeout: 15000 }, async () => {
    const h = await start();
    try {
      assert.deepStrictEqual(h.mb.leaseDefaults(), { stepMinutes: 30, approvalMinutes: 10 });
    } finally { h.ext.deactivate(); }
  });

  it("the CLI decide works end to end against the fake host", { timeout: 40000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "cli task");
      const exact = "npm test";
      h.zoo.ask("task-1", "command", exact);
      await until(() => msg(h, "zoo-approval").length === 1, 30000);
      const hash = sha256(`command:${exact}`);
      const env = { ...process.env, AGENT_BRIDGE_NAME: "claude" };
      // The CLI must resolve the repo's own server build, not the test's empty
      // bridge home (same as test/auto-resume.test.ts).
      delete env.AGENT_BRIDGE_HOME;
      const out = execFileSync(process.execPath, [cli, "--workspace", h.ws, "decide", req.id, "approve", hash, "from the CLI"], { encoding: "utf8", env });
      const parsed = JSON.parse(out);
      assert.strictEqual(parsed.applied, true, `CLI decide applies: ${out}`);
      await until(() => h.zoo.primaryPresses === 1);
      // A second decide on the same (still pending) approval: not applied twice.
      const out2 = execFileSync(process.execPath, [cli, "--workspace", h.ws, "decide", req.id, "approve", hash, "again"], { encoding: "utf8", env });
      assert.strictEqual(JSON.parse(out2).applied, false, "a second press on the same decision is not applied");
      assert.strictEqual(h.zoo.primaryPresses, 1, "still exactly one press");
    } finally { h.ext.deactivate(); }
  });
});
