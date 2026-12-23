// #199: approve/reject of an outside-workspace readFile prompt is never
// confirmed — the press-confirm watch (#178) always ends PRESS NOT CONFIRMED.
// A readFile ask is a `tool` prompt; when its detail names a path OUTSIDE the
// workspace, neither decision can produce the settle signal the watch needs
// (a newer host message or taskActive): approving fails the read (the host
// never proceeds past it) and rejecting denies the tool. The press itself is
// the decision's whole effect, so it must be settled as confirmed at once,
// never reported PRESS NOT CONFIRMED. Fake-host harness following
// test/v178-press-confirm.test.ts.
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
  cancelCurrentTask() {}
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  async pressPrimaryButton() { this.primaryPresses++; }
  async pressSecondaryButton() { this.secondaryPresses++; }
  say(taskId: string, say: string, text: string, ts = Date.now()) { this.emit("message", { taskId, message: { type: "say", say, text, ts } }); }
  ask(taskId: string, ask: string, text = "", ts = Date.now()) { this.emit("message", { taskId, message: { type: "ask", ask, text, ts } }); }
}

let shown: Array<{ kind: string; text: string }> = [];
function setup() {
  const ws = mkdtemp("ab-v199-");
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

describe("agent-bridge #199: a press on an outside-workspace readFile prompt is confirmed", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  const savedGrace = process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS;
  const savedConfirm = process.env.AGENT_BRIDGE_PRESS_CONFIRM_MS;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
    process.env.AGENT_BRIDGE_APPROVAL_NOTIFY_MS = "500";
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

  const msg = (h: any, subject: string) => h.mb.transcript(h.ws, 500).filter((m: any) => m.subject === subject);

  async function arrive(h: { ws: string; zoo: FakeZoo; mb: any }, body = "read the config") {
    const req = h.mb.sendMessage(h.ws, "bob", "zoo", body);
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    return req;
  }


  it("an approve on a readFile prompt naming an outside path is confirmed at once, never PRESS NOT CONFIRMED", { timeout: 120000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "read the config");
      // A tool ask whose detail names a path outside the workspace: /etc/passwd
      // is never inside the temp workspace.
      h.zoo.ask("task-1", "tool", "readFile /etc/passwd");
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")), 30000);
      const hash = sha256("tool:readFile /etc/passwd");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, `the decision applies: ${r.result}`);
      await until(() => h.zoo.primaryPresses === 1, 30000);
      // Nothing settles the ask in the host: no newer message, no taskActive —
      // the read cannot proceed, so none will ever come. #199: the press must
      // still be confirmed, because the press is the decision's whole effect.
      await until(() => msg(h, "approval-decided").some((m: any) => /press confirmed/i.test(m.body)), 5000);
      const decided = msg(h, "approval-decided");
      assert.ok(decided.some((m: any) => /press confirmed/i.test(m.body)), "a press confirmed note is sent");
      // Wait out the confirm window: no PRESS NOT CONFIRMED may follow.
      await sleep(2500);
      assert.ok(!msg(h, "approval-decided").some((m: any) => /PRESS NOT CONFIRMED/.test(m.body)), "no PRESS NOT CONFIRMED for an outside-workspace readFile press");
    } finally { h.ext.deactivate(); }
  });

  it("a reject on the same prompt is confirmed at once too", { timeout: 120000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "read the config");
      h.zoo.ask("task-1", "tool", "readFile /etc/passwd");
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")), 30000);
      const hash = sha256("tool:readFile /etc/passwd");
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "reject", hash, "");
      assert.strictEqual(r.applied, true, `the decision applies: ${r.result}`);
      await until(() => h.zoo.secondaryPresses === 1);
      await until(() => msg(h, "approval-decided").some((m: any) => /press confirmed/i.test(m.body)), 5000);
      await sleep(2500);
      assert.ok(!msg(h, "approval-decided").some((m: any) => /PRESS NOT CONFIRMED/.test(m.body)), "no PRESS NOT CONFIRMED for a rejected outside-workspace readFile press");
    } finally { h.ext.deactivate(); }
  });

  it("a readFile prompt naming a path INSIDE the workspace keeps the #178 watch", { timeout: 120000 }, async () => {
    const h = await start({ lead: "claude" });
    try {
      const req = await arrive(h, "read the config");
      const inside = path.join(h.ws, "notes.txt");
      h.zoo.ask("task-1", "tool", `readFile ${inside}`);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")), 30000);
      const hash = sha256(`tool:readFile ${inside}`);
      const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, true, r.result);
      await until(() => h.zoo.primaryPresses === 1);
      // No settle arrives: the #178 watch still applies, so within the window
      // there is no press-confirmed note yet (the immediate #199 settle is
      // only for outside paths).
      await sleep(300);
      assert.ok(!msg(h, "approval-decided").some((m: any) => /press confirmed/i.test(m.body)), "an inside-workspace readFile press is not confirmed early");
    } finally { h.ext.deactivate(); }
  });
});
