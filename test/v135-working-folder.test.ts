// #135: the #98 guard keys on the WORKING FOLDER, not on every path a brief
// happens to name. The 2026-11-11 incident: a brief whose working folder was
// a RELATIVE worktree path ("Work in the worktree dev/ab-c711") and which
// also named absolute main-checkout paths (<ws>/corpora/x, <ws>/tmp/t) was
// refused at start, because namedWorktree only looks at absolute paths —
// the relative worktree was never found, so namesMain won.
//
// Fixed: namedWorktree also resolves workspace-relative tokens (a token
// counts only when path.join(ws, token) exists as a folder), so a brief with
// a relative worktree working folder is pinned to that worktree even when it
// names main-checkout paths elsewhere. At decide, a `cd <dir>` scopes the git
// write that follows it in the same command chain — but only the LAST cd
// before the write: a later `cd` to somewhere else cancels it.
//
// Tests first: every test here was written before the fix and seen failing.
// Every folder a test creates is removed in after() (#113, owner ruling
// 2026-11-01: "clean up their own from now on as a rule").
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

const made: string[] = []; // every mkdtemp folder, removed in after()
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

function initRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "file.txt"), "one\n");
  git(dir, "add", "file.txt");
  git(dir, "commit", "-q", "-m", "init");
}

/**
 * The workspace repo at `main` with its own worktree at `main/dev/wt-c711`
 * (named like the incident's dev/ab-c711), plus folders under the main
 * checkout a brief may name for other reasons (corpora, tmp).
 */
function worktreeLayout() {
  const base = tmp("ab-135wf-");
  const main = path.join(base, "repo");
  initRepo(main);
  const worktree = path.join(main, "dev", "wt-c711");
  git(main, "worktree", "add", "-q", "-b", "wt-c711", worktree);
  // folders a brief may name alongside the working folder (the incident
  // named <ws>/corpora/... and <ws>/tmp/t)
  fs.mkdirSync(path.join(main, "corpora", "x"), { recursive: true });
  fs.mkdirSync(path.join(main, "tmp", "t"), { recursive: true });
  fs.writeFileSync(path.join(main, "corpora", "x", "doc.md"), "doc\n");
  return {
    main: fs.realpathSync(main),
    worktree: fs.realpathSync(worktree),
    nativeWorktree: fs.realpathSync.native(worktree),
    nativeMain: fs.realpathSync.native(main),
  };
}

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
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
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup(ws: string) {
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
    env: { appName: "Visual Studio Code - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("#135: the #98 guard keys on the working folder", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(tmp("ab-135wf-home-"), "bridge-home");
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return current.fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => {
    Module._load = origLoad;
    if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
    for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  });

  const LEAD_POLICY = { workspace: "w", lead: "claude", workers: { git: "commit-only" } };

  async function start(ws: string) {
    current = setup(ws);
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(LEAD_POLICY));
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  // The incident's brief: a RELATIVE worktree working folder plus absolute
  // main-checkout paths named for other reasons.
  function relativeBrief(l: ReturnType<typeof worktreeLayout>): string {
    return `Work in the worktree dev/wt-c711. Also read ${l.main}/corpora/x/doc.md and write scratch to ${l.main}/tmp/t.`;
  }

  it("(1a) a brief with a RELATIVE worktree working folder plus main-checkout paths starts, pinned to the worktree", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", relativeBrief(l));
      await until(() => zoo.tasks.length === 1 || mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      assert.strictEqual(zoo.tasks.length, 1, `the task starts: ${JSON.stringify(mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id)?.body)}`);
      assert.match(zoo.tasks[0], new RegExp(`WORKTREE PIN: work in ${escapeRe(l.nativeWorktree)}`), "the task is pinned to the worktree");
    } finally { ext.deactivate(); }
  });

  it("(1b) the same brief with an ABSOLUTE worktree path starts, pinned to the worktree (guard)", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in the worktree ${l.worktree}. Also read ${l.main}/corpora/x/doc.md and write scratch to ${l.main}/tmp/t.`);
      await until(() => zoo.tasks.length === 1 || mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      assert.strictEqual(zoo.tasks.length, 1, `the task starts: ${JSON.stringify(mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id)?.body)}`);
      assert.match(zoo.tasks[0], new RegExp(`WORKTREE PIN: work in ${escapeRe(l.nativeWorktree)}`), "the task is pinned to the worktree");
    } finally { ext.deactivate(); }
  });

  // A decide run: a neutral brief starts a task, then the worker's pending
  // approval is the given ask text, and the lead approves it.
  async function decideGit(l: ReturnType<typeof worktreeLayout>, askText: string) {
    const h = await start(l.main);
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", "do the thing");
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    h.zoo.ask("task-1", "tool", askText);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")));
    const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", h.mb.approvalHash("tool", askText), "go ahead");
    return { h, r };
  }

  it("(2) cd <worktree> && git commit is approvable", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run command in ${l.main}: cd ${l.worktree} && git commit -m x`);
    try {
      assert.strictEqual(r.applied, true, r.result);
    } finally { h.ext.deactivate(); }
  });

  it("(2b) cd <worktree> && cd <main> && git commit is refused (a later cd cancels it)", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run command in ${l.main}: cd ${l.worktree} && cd ${l.main} && git commit -m x`);
    try {
      assert.strictEqual(r.applied, false, "the last cd before the write is the main checkout");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("(3) cd <main> && git commit is refused", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run command in ${l.main}: cd ${l.main} && git commit -m x`);
    try {
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("(4) git -C <main> commit is refused", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run git command in ${l.main}: git -C ${l.main} commit -m x`);
    try {
      assert.strictEqual(r.applied, false, "-C must not hide the write sub-command");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("(5) a brief whose working folder is the main checkout is still refused", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${l.main} on the fix.`);
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const refused = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(refused.body, /REFUSED \(#98\)/);
      assert.strictEqual(zoo.tasks.length, 0, "no host task was started");
    } finally { ext.deactivate(); }
  });

  it("(7) cd <worktree> && git -C <main> commit is refused (the -C decides, not the cd)", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run command in ${l.main}: cd ${l.worktree} && git -C ${l.main} commit -m x`);
    try {
      assert.strictEqual(r.applied, false, "a write with -C is decided by the -C directory only");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("(6) a worktree path mentioned only as an argument is still refused", { timeout: 20000 }, async () => {
    const l = worktreeLayout();
    const { h, r } = await decideGit(l, `Run git command in ${l.main}: git add ${l.worktree}/file.txt`);
    try {
      assert.strictEqual(r.applied, false, "a path argument proves nothing about the cwd");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
