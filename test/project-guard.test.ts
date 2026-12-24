// The policy project's clone has a main checkout of its own: worker git is
// refused there too, when the workspace folder itself is not a git repository
// (docs/superpowers/specs/2026-12-23-mesh-project-queue-design.md section 1).
// Fake-host harness following test/v071-worktree-pin.test.ts.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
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

const REPO = "https://example.test/o/r.git";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function repoAt(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "file.txt"), "one\n");
  git(dir, "add", "file.txt");
  git(dir, "commit", "-q", "-m", "init");
}

/** A workspace that is NOT a repository, with the project cloned at `r` and one worktree inside the clone. */
function projectWorkspace() {
  const ws = mkdtemp("ab-guard-");
  const clone = path.join(ws, "r");
  repoAt(clone);
  git(clone, "remote", "add", "origin", REPO);
  git(clone, "worktree", "add", "-q", "-b", "wt-a", path.join(clone, "wt-a"));
  return { ws, main: fs.realpathSync.native(clone), worktree: fs.realpathSync.native(path.join(clone, "wt-a")) };
}

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
  pressed: string[] = [];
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
  async pressPrimaryButton() { this.pressed.push("approve"); }
  async pressSecondaryButton() { this.pressed.push("reject"); }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "p", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup(main: string) {
  const ws = main; // the workspace IS the main checkout (the incident's setup)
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

describe("the project clone's main checkout is guarded", () => {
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

  async function start(ws: string, policy: string) {
    current = setup(ws);
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), policy);
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const POLICY = JSON.stringify({ workspace: "w", lead: "claude", workers: { git: "commit-only" }, project: { repo: REPO, path: "r" } });

  /** Start a task, leave `command` waiting for approval, and approve it. */
  async function approve(h: { ws: string; zoo: FakeZoo; mb: any }, command: string) {
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", "do the thing");
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    h.zoo.ask("task-1", "command", command);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")));
    return h.mb.decideApproval(h.ws, "claude", req.id, "approve", h.mb.approvalHash("command", command), "go ahead");
  }

  const auditOf = (ws: string) => fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");

  it("refuses decide approve on a git write in the project clone's main checkout", { timeout: 20000 }, async () => {
    const { ws, main } = projectWorkspace();
    const h = await start(ws, POLICY);
    try {
      const r = await approve(h, `git -C ${main} commit -m x`);
      assert.strictEqual(r.applied, false, "the approve was not applied");
      assert.match(r.result, /main checkout/i);
      assert.ok(r.result.includes(main), `the result names the clone's main checkout: ${r.result}`);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
      assert.ok(auditOf(ws).includes('"approval-decide-refused-main-checkout"'), "the refusal is audited");
    } finally { h.ext.deactivate(); }
  });

  it("allows the same write scoped to a worktree of the project clone", { timeout: 20000 }, async () => {
    const { ws, worktree } = projectWorkspace();
    const h = await start(ws, POLICY);
    try {
      const r = await approve(h, `git -C ${worktree} commit -m x`);
      assert.strictEqual(r.applied, true, r.result);
    } finally { h.ext.deactivate(); }
  });

  it("refuses to start a task whose named folder is the project clone's main checkout", { timeout: 20000 }, async () => {
    const { ws, main } = projectWorkspace();
    const h = await start(ws, POLICY);
    try {
      const req = h.mb.sendMessage(ws, "claude", "zoo", `Work in ${main} on the fix.`);
      // A task started instead of a refusal is a different fault from a slow reply: say which.
      await until(() => h.zoo.tasks.length > 0 || h.mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id), 15000);
      assert.strictEqual(h.zoo.tasks.length, 0, "no host task was started");
      const reply = h.mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(reply.body, /REFUSED \(#98\)/);
      assert.ok(reply.body.includes(main), "the refusal names the clone's main checkout");
    } finally { h.ext.deactivate(); }
  });

  it("refuses the clone's main checkout when the workspace is itself a worktree", { timeout: 30000 }, async () => {
    // The clone's path lies inside the workspace's worktree: that must not
    // read as "the request names a worktree".
    const outer = mkdtemp("ab-guard-outer-");
    repoAt(outer);
    const ws = path.join(mkdtemp("ab-guard-wt-"), "ws");
    git(outer, "worktree", "add", "-q", "-b", "seat", ws);
    const clone = path.join(ws, "r");
    repoAt(clone);
    git(clone, "remote", "add", "origin", REPO);
    const main = fs.realpathSync.native(clone);
    const h = await start(ws, POLICY);
    try {
      const req = h.mb.sendMessage(ws, "claude", "zoo", `Work in ${main} on the fix.`);
      await until(() => h.zoo.tasks.length > 0 || h.mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id), 15000);
      assert.strictEqual(h.zoo.tasks.length, 0, "no host task was started");
      const reply = h.mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(reply.body, /REFUSED \(#98\)/);
    } finally { h.ext.deactivate(); }
  });

  it("still guards the workspace's own repository when policy.json is invalid", { timeout: 20000 }, async () => {
    const ws = mkdtemp("ab-guard-repo-");
    repoAt(ws);
    const h = await start(ws, "{not json");
    try {
      const r = await approve(h, `git -C ${fs.realpathSync.native(ws)} commit -m x`);
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /main checkout/i);
    } finally { h.ext.deactivate(); }
  });
});
