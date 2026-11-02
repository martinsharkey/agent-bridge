// v0.7.1 #98 (P0, data loss): a worker in the same window as the main
// checkout runs git in the main checkout. Two incidents on 2026-10-31: a
// worker removed its own worktree, then ran `git reset` in the main checkout,
// discarding the owner's uncommitted work. A reference-transaction guard can't
// catch a reset that keeps HEAD in place, and the rulebook forbids
// branch-changing git in the main checkout (§2) but only lead review enforced
// it. This makes the bridge itself refuse:
//
//  1. PIN: when a request names a worktree (a git worktree of the workspace
//     repo, i.e. in `git worktree list`), the doorbell prefixes the task text
//     with a pin: work in <worktree>, never the main checkout (<main>).
//  2. REFUSE AT START: the doorbell refuses (refusal message, audited) to
//     start a worker task whose named folder is the MAIN checkout of a git
//     repo when policy workers.git is other than "none".
//  3. REFUSE AT DECIDE: decide-approve is refused (audited) for a git write
//     command whose detail names the main checkout as its working directory.
//  4. The interrupt reply states the instruction runs as a NEW task with no
//     memory of the interrupted one.
//
// Tests first: every test here was written before the implementation and seen
// failing against it.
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

/** A real git repo at `main`, with one worktree at `main/wt-a` on branch wt-a. */
function gitRepo(): { main: string; worktree: string; nativeMain: string; nativeWorktree: string } {
  const base = mkdtemp("ab-wt98-");
  const main = path.join(base, "repo");
  fs.mkdirSync(main, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "test@example.com");
  git(main, "config", "user.name", "test");
  fs.writeFileSync(path.join(main, "file.txt"), "one\n");
  git(main, "add", "file.txt");
  git(main, "commit", "-q", "-m", "init");
  // The worktree lives INSIDE the repo folder (like dev/ab-wt-*), so it is a
  // subdirectory the workspace can name, and `git worktree list` reports it.
  const worktree = path.join(main, "wt-a");
  git(main, "worktree", "add", "-q", "-b", "wt-a", worktree);
  // macOS: os.tmpdir() is /var/folders but git reports /private/var/folders.
  // A lead's request names the real path, so the test does too.
  // Windows: realpathSync keeps os.tmpdir()'s 8.3 short name (C:\Users\NAME~1),
  // while git reports the long name with forward slashes. The requests use the
  // short spelling, as a lead on Windows may (#98); the pin reports the native
  // long spelling, which the assertions read from realpathSync.native.
  return {
    main: fs.realpathSync(main),
    worktree: fs.realpathSync(worktree),
    nativeMain: fs.realpathSync.native(main),
    nativeWorktree: fs.realpathSync.native(worktree),
  };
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

describe("v0.7.1 #98: the doorbell pins and refuses the main checkout", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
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

  async function start(main: string, policy?: object) {
    current = setup(main);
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

  const LEAD_POLICY = { workspace: "w", lead: "claude", workers: { git: "commit-only" } };

  it("a request that names a worktree gets the pin: work there, never the main checkout", { timeout: 20000 }, async () => {
    const { main, worktree, nativeMain, nativeWorktree } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, LEAD_POLICY);
    try {
      mb.sendMessage(ws, "claude", "zoo", `Work in ${worktree} on the fix.`);
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], new RegExp(`WORKTREE PIN: work in ${escapeRe(nativeWorktree)}`), "the task text pins the worktree");
      assert.match(zoo.tasks[0], /Never work in, or run git in, the main checkout/, "the pin names the main checkout as forbidden");
      assert.match(zoo.tasks[0], new RegExp(escapeRe(nativeMain)), "the pin names the main checkout path");
    } finally { ext.deactivate(); }
  });

  it("a request whose named folder is the MAIN checkout is refused and audited (workers.git other than none)", { timeout: 20000 }, async () => {
    const { main, worktree } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, LEAD_POLICY);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${main} on the fix.`);
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const refused = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(refused.body, /REFUSED \(#98\)/, "the request is refused");
      assert.match(refused.body, /main checkout/i, "the refusal names the main checkout");
      assert.strictEqual(zoo.tasks.length, 0, "no host task was started");
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(audit.includes('"task-refused-main-checkout"'), "the refusal is audited");
    } finally { ext.deactivate(); }
  });

  it("with workers.git none the main checkout is not refused at start (no git to lose)", { timeout: 20000 }, async () => {
    const { main } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, { workspace: "w", lead: "claude", workers: { git: "none" } });
    try {
      mb.sendMessage(ws, "claude", "zoo", `Work in ${main} on the fix.`);
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /Work in /, "the task starts normally");
    } finally { ext.deactivate(); }
  });

  it("a request naming neither the main checkout nor a worktree starts normally", { timeout: 20000 }, async () => {
    const { main } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, LEAD_POLICY);
    try {
      mb.sendMessage(ws, "claude", "zoo", "Please summarise the README.");
      await until(() => zoo.tasks.length === 1);
      assert.ok(!/WORKTREE PIN/.test(zoo.tasks[0]), "no pin for an ordinary request");
      assert.ok(!mb.transcript(ws, 50).some((m: any) => m.refusal), "no refusal for an ordinary request");
    } finally { ext.deactivate(); }
  });

  it("decide approve on a git write command in the main checkout is refused and audited", { timeout: 20000 }, async () => {
    const { main } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, LEAD_POLICY);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "do the thing");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      // The worker's pending approval: a git write command with the MAIN
      // checkout as its working directory (Zoo 3.93 execute_command's cwd
      // parameter — corpora/vendor/zoo-code/observed/command-matcher-3.93.md).
      zoo.ask("task-1", "tool", `Run git command in ${main}: git add -A`);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "approval-zoo.json")));
      const rec = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "approval-zoo.json"), "utf8"));
      const hash = mb.approvalHash("tool", `Run git command in ${main}: git add -A`);
      const r = mb.decideApproval(ws, "claude", req.id, "approve", hash, "go ahead");
      assert.strictEqual(r.applied, false, "the approve was not applied");
      assert.match(r.result, /main checkout/i, "the result names the main checkout");
      assert.strictEqual(zoo.pressed.length, 0, "nothing was pressed");
      const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      assert.ok(audit.includes('"approval-decide-refused-main-checkout"'), "the refusal is audited");
    } finally { ext.deactivate(); }
  });

  it("the interrupt reply states the new task has no memory of the interrupted one", { timeout: 20000 }, async () => {
    const { main, worktree } = gitRepo();
    const { ws, zoo, ext, mb } = await start(main, LEAD_POLICY);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${worktree} on the fix.`);
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      mb.interruptSeat(ws, "claude", "zoo", "changed priority");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const reply = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(reply.body, /INTERRUPTED by claude: changed priority/, "the reply names who and why");
      assert.match(reply.body, /new task/i, "the reply says the instruction runs as a new task");
      assert.match(reply.body, /no memory of the interrupted/i, "the reply says the new task has no memory of the old one");
    } finally { ext.deactivate(); }
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
