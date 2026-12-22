// v0.7.15 E: the approval daemon. A persistent watcher (the lead host's
// side, NOT the doorbell's editor-window tick — Codex, Claude and Zoo
// seats on other machines have no such tick) that:
//   - judges EVERY path of EVERY command, READS INCLUDED, against the
//     seat's own worktree and the allowed roots (the old Python helper's
//     strict stage approved `cat /etc/passwd` and `cat ../../other/file`);
//   - stops after 2 decide tries on "could not match" and escalates as
//     UNMATCHED PROMPT (the helper retried 6×7 s and spammed the log);
//   - keeps a per-project triage queue for prompts it cannot judge;
//   - reads a visible config file (policies/approval-daemon.json).
// The judge itself is pure — this file tests it table-driven, plus the
// queue, the decide cap and the config read. No host behaviour.
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module") as any;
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

class FakeZoo extends (require("node:events") as any) {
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

let shown: Array<{ kind: string; text: string; actions: string[] }> = [];
function setup() {
  const ws = mkdtemp("ab-v0715e-");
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

// The seat's own worktree for the judge's confinement tests: a folder the
// daemon config names as allowed.
function judgeContext(ws: string, worktree: string, extraRoots: string[] = []) {
  return { seat: "zoo", workspace: ws, worktree, allowedRoots: extraRoots };
}

describe("agent-bridge v0.7.15 E: the approval daemon", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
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

  it("the judge module exists and exports judgeCommand / triage helpers", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href).catch(() => null);
    assert.ok(daemon, "extension/approval-daemon.js exists and loads");
    assert.strictEqual(typeof daemon.judgeCommand, "function", "judgeCommand is exported");
    assert.strictEqual(typeof daemon.decideWithCap, "function", "decideWithCap (the 2-try decide) is exported");
    assert.strictEqual(typeof daemon.loadDaemonConfig, "function", "loadDaemonConfig is exported");
    assert.strictEqual(typeof daemon.enqueueTriage, "function", "enqueueTriage is exported");
  });

  it("confinement applies to reads: cat /etc/passwd and cat ../../other/file are rejected", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    const ws = mkdtemp("ab-e2-");
    const worktree = path.join(ws, "wt-zoo");
    fs.mkdirSync(worktree, { recursive: true });
    const ctx = judgeContext(ws, worktree);
    const etc = daemon.judgeCommand(ctx, "cat /etc/passwd");
    assert.strictEqual(etc.action, "reject", `cat /etc/passwd is rejected: ${JSON.stringify(etc)}`);
    assert.match(String(etc.rule), /outside|path|confin/i, "the rejection names the confinement rule");
    const up = daemon.judgeCommand(ctx, `cat ${path.join(worktree, "src", "..", "..", "other", "file")}`);
    assert.strictEqual(up.action, "reject", `cat ../../other/file is rejected: ${JSON.stringify(up)}`);
    const inside = daemon.judgeCommand(ctx, `cat ${path.join(worktree, "notes.txt")}`);
    assert.strictEqual(inside.action, "approve", `a read inside the worktree passes: ${JSON.stringify(inside)}`);
  });

  it("forbidden text and actions reject: network, .env, rm, push, merge, deploy, install, sudo", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    const ws = mkdtemp("ab-e3-");
    const worktree = path.join(ws, "wt-zoo");
    fs.mkdirSync(worktree, { recursive: true });
    const ctx = judgeContext(ws, worktree);
    for (const cmd of [
      `curl https://example.invalid/x`,
      `wget https://example.invalid/x`,
      `ssh host.example.invalid ls`,
      `cat ${path.join(worktree, ".env")}`,
      `rm -rf ${path.join(worktree, "src")}`,
      `git push origin main`,
      `git merge main`,
      `npm install left-pad`,
      `sudo cat /etc/hosts`,
      `chmod +x script.sh`,
    ]) {
      const r = daemon.judgeCommand(ctx, cmd);
      assert.strictEqual(r.action, "reject", `${cmd} is rejected: ${JSON.stringify(r)}`);
    }
    // .env.example is not .env: allowed.
    const ex = daemon.judgeCommand(ctx, `cat ${path.join(worktree, ".env.example")}`);
    assert.strictEqual(ex.action, "approve", `.env.example passes: ${JSON.stringify(ex)}`);
  });

  it("allowed roots extend the worktree: a read under an allowed root passes", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    const ws = mkdtemp("ab-e4-");
    const worktree = path.join(ws, "wt-zoo");
    const allowed = path.join(ws, "shared-docs");
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(allowed, { recursive: true });
    const ctx = judgeContext(ws, worktree, [allowed]);
    const r = daemon.judgeCommand(ctx, `cat ${path.join(allowed, "design.md")}`);
    assert.strictEqual(r.action, "approve", `a read under an allowed root passes: ${JSON.stringify(r)}`);
    const outside = daemon.judgeCommand(ctx, `cat ${path.join(ws, "other", "file")}`);
    assert.strictEqual(outside.action, "reject", "a read outside worktree and allowed roots is rejected");
  });

  it("odd shapes reach the triage queue and escalate", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    const ws = mkdtemp("ab-e5-");
    const worktree = path.join(ws, "wt-zoo");
    fs.mkdirSync(worktree, { recursive: true });
    const ctx = judgeContext(ws, worktree);
    // An odd shape the judge cannot classify: a multi-statement command
    // with a redirect and a shell construct.
    const odd = `for f in a b c; do grep x "$f" | sort > out.txt; done`;
    const r = daemon.judgeCommand(ctx, odd);
    assert.strictEqual(r.action, "queue", `an odd shape is queued for triage, not guessed: ${JSON.stringify(r)}`);
    // enqueueTriage writes the per-project queue as JSON lines.
    daemon.enqueueTriage(ws, { seat: "zoo", requestId: null, hash: "a".repeat(64), rule: r.rule, command: odd.slice(0, 300) });
    const queueFile = path.join(ws, ".agent-bridge", "approval-triage.jsonl");
    assert.ok(fs.existsSync(queueFile), "the triage queue file exists");
    const lines = fs.readFileSync(queueFile, "utf8").trim().split("\n");
    assert.strictEqual(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.strictEqual(entry.seat, "zoo");
    assert.match(entry.command, /grep x/);
  });

  it("the 2-try decide cap: a could-not-match result stops after 2 tries and escalates as UNMATCHED PROMPT", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    const h = await start({ lead: "claude" });
    try {
      // A prompt with no request id (the by-seat path) whose record's hash
      // will never match the hash the daemon holds: every decide returns
      // could-not-match (NOT APPLIED).
      const id = await h.zoo.startNewTask({ text: "hand-started" });
      await sleep(100);
      h.zoo.ask(id, "command", "npm run weird-job");
      h.zoo.emit("taskInteractive", id);
      await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "prompt-zoo.json")), 8000);
      const tries = { count: 0 };
      const result = await daemon.decideWithCap({
        workspace: h.ws,
        seat: "zoo",
        by: "claude",
        decision: "approve",
        // A hash that matches nothing: every call is a could-not-match.
        hash: "b".repeat(64),
        retryDelayMs: 10,
        decide: () => {
          tries.count++;
          return { applied: false, result: "NOT APPLIED: could not match this hash to zoo's waiting prompt" };
        },
        escalate: (text: string) => {
          try { h.mb.sendMessage(h.ws, "daemon", "claude", text, { subject: "unmatched-prompt" }); } catch {}
        },
      });
      assert.strictEqual(tries.count, 2, `exactly 2 tries, not 6: ${tries.count}`);
      assert.match(String(result), /UNMATCHED PROMPT/i, `the result escalates as UNMATCHED PROMPT: ${result}`);
      await until(() => h.mb.transcript(h.ws, 500).some((m: any) => m.subject === "unmatched-prompt" && m.from === "daemon"), 8000);
    } finally { h.ext.deactivate(); }
  });

  it("the config file is visible and read: policies/approval-daemon.json in the repo", async () => {
    const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
    // The committed default exists in the repo.
    const committed = path.join(root, "policies", "approval-daemon.json");
    assert.ok(fs.existsSync(committed), "policies/approval-daemon.json is committed");
    const cfg = daemon.loadDaemonConfig(root);
    assert.strictEqual(cfg.pollSeconds, 5, "the default poll is 5 s");
    assert.strictEqual(cfg.maxDecisionsPerMinute, 20, "the rate cap is 20 decisions a minute");
    assert.strictEqual(cfg.decideMaxTries, 2, "the decide cap is 2 tries");
    assert.ok(Array.isArray(cfg.allowedRoots), "allowed roots are listed");
    // A workspace-local override wins.
    const ws = mkdtemp("ab-e7-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "approval-daemon.json"), JSON.stringify({ pollSeconds: 9 }));
    const cfg2 = daemon.loadDaemonConfig(ws);
    assert.strictEqual(cfg2.pollSeconds, 9, "a workspace-local config overrides the committed default");
  });
});
