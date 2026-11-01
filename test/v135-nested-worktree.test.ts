// #135: the #98 guard treated a worktree of a NESTED repo (a separate clone
// inside the workspace, e.g. dev/agent-bridge with its worktree
// dev/agent-bridge-116) as the workspace's main checkout. It only knew the
// workspace repo's own worktrees, and containsPath matches any path under the
// main folder, so every brief for work in that worktree was refused at start
// (incident, 2026-11-01: e21c2fd1 refused within 1 s), and a git write there
// would be refused at decide.
//
// Fixed: a named folder is resolved to its own repo. A worktree of any repo
// (the workspace's or a nested one) is pinned, not refused, and the pin names
// both main checkouts; a main checkout, the workspace's or a nested clone's,
// is still refused. At decide, Zoo's ask text does not show the cwd, so only
// a git write scoped with `git -C <worktree>` is exempt; a write that merely
// mentions a worktree path, or `git -C <main checkout>`, is still refused.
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
 * The workspace repo at `main` with its own worktree `main/wt-a`, and a
 * separate clone nested inside it at `main/dev/inner` with ITS worktree at
 * `main/dev/inner-wt` (a tool's clone at dev/<tool> with its worktree at dev/<tool>-<n>).
 */
function nestedLayout() {
  const base = tmp("ab-135-");
  const main = path.join(base, "repo");
  initRepo(main);
  const wsWorktree = path.join(main, "wt-a");
  git(main, "worktree", "add", "-q", "-b", "wt-a", wsWorktree);
  const inner = path.join(main, "dev", "inner");
  initRepo(inner);
  const innerWorktree = path.join(main, "dev", "inner-wt");
  git(inner, "worktree", "add", "-q", "-b", "inner-wt", innerWorktree);
  // macOS: os.tmpdir() is /var/folders but git reports /private/var/folders;
  // a lead names the real path, as in v071-worktree-pin.
  return {
    main: fs.realpathSync(main),
    wsWorktree: fs.realpathSync(wsWorktree),
    inner: fs.realpathSync(inner),
    innerWorktree: fs.realpathSync(innerWorktree),
    nativeInnerWorktree: fs.realpathSync.native(innerWorktree),
    nativeInner: fs.realpathSync.native(inner),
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

describe("#135: a worktree of a nested repo is pinned, not refused as the main checkout", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(tmp("ab-135-home-"), "bridge-home");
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

  it("a brief naming a nested repo's worktree starts, pinned to that worktree", { timeout: 20000 }, async () => {
    const l = nestedLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${l.innerWorktree} (set it as the command's working directory).`);
      await until(() => zoo.tasks.length === 1 || mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      assert.strictEqual(zoo.tasks.length, 1, `the task starts: ${JSON.stringify(mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id)?.body)}`);
      assert.match(zoo.tasks[0], new RegExp(`WORKTREE PIN: work in ${escapeRe(l.nativeInnerWorktree)}`), "the task is pinned to the nested worktree");
      assert.match(zoo.tasks[0], /Never work in, or run git in, the main checkouts? \(/, "the pin forbids the main checkouts");
      const pin = zoo.tasks[0].slice(zoo.tasks[0].indexOf("WORKTREE PIN"));
      assert.ok(pin.includes(l.nativeInner), "the pin names the nested clone's own main checkout");
      // As a whole path: the workspace path is a prefix of the nested one.
      assert.match(pin, new RegExp(`${escapeRe(fs.realpathSync.native(l.main))}(?![\\\\/\\w-])`), "the pin names the workspace's main checkout, where the owner's uncommitted work lives");
    } finally { ext.deactivate(); }
  });

  it("a brief naming a file inside the nested worktree is pinned the same way", { timeout: 20000 }, async () => {
    const l = nestedLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      mb.sendMessage(ws, "claude", "zoo", `Edit ${path.join(l.innerWorktree, "file.txt")}.`);
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], new RegExp(`WORKTREE PIN: work in ${escapeRe(l.nativeInnerWorktree)}`));
    } finally { ext.deactivate(); }
  });

  it("a brief naming the nested clone's MAIN checkout is still refused", { timeout: 20000 }, async () => {
    const l = nestedLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${l.inner} on the fix.`);
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const refused = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(refused.body, /REFUSED \(#98\)/);
      assert.strictEqual(zoo.tasks.length, 0, "no host task was started");
    } finally { ext.deactivate(); }
  });

  it("a brief naming the workspace's main checkout is still refused", { timeout: 20000 }, async () => {
    const l = nestedLayout();
    const { ws, zoo, ext, mb } = await start(l.main);
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", `Work in ${l.main} on the fix.`);
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      const refused = mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id);
      assert.match(refused.body, /REFUSED \(#98\)/);
      assert.strictEqual(zoo.tasks.length, 0);
    } finally { ext.deactivate(); }
  });

  // `command` may hold {dir} (the named folder) and {main} (the workspace's
  // main checkout). Zoo's ask text does not show the command's cwd, so only a
  // write scoped with `git -C <worktree>` proves where it runs.
  async function decideGit(dir: string, command: string) {
    const l = nestedLayout();
    const target = dir === "inner-wt" ? l.innerWorktree : dir === "wt-a" ? l.wsWorktree : dir === "inner" ? l.inner : l.main;
    command = command.split("{dir}").join(target).split("{main}").join(l.main);
    const h = await start(l.main);
    // A neutral brief, so the decide guard is tested apart from the start guard.
    const req = h.mb.sendMessage(h.ws, "claude", "zoo", "do the thing");
    await until(() => h.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "inflight-zoo.json")));
    // dir "none": the ask text is the bare command, with no folder in prose.
    const text = dir === "none" ? command : `Run git command in ${target}: ${command}`;
    h.zoo.ask("task-1", "tool", text);
    await until(() => fs.existsSync(path.join(h.ws, ".agent-bridge", "approval-zoo.json")));
    const r = h.mb.decideApproval(h.ws, "claude", req.id, "approve", h.mb.approvalHash("tool", text), "go ahead");
    return { h, r };
  }

  it("decide approve on a git write scoped to a nested repo's worktree (git -C) is applied", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("inner-wt", "git -C {dir} add file.txt");
    try {
      assert.strictEqual(r.applied, true, r.result);
    } finally { h.ext.deactivate(); }
  });

  it("decide approve on a git write scoped to the workspace repo's own worktree (git -C) is applied", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("wt-a", "git -C {dir} commit -m fix");
    try {
      assert.strictEqual(r.applied, true, r.result);
    } finally { h.ext.deactivate(); }
  });

  it("decide approve on a git write that only MENTIONS a worktree path is still refused", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("none", "git add {main}/dev/inner-wt/file.txt");
    try {
      assert.strictEqual(r.applied, false, "a path argument proves nothing about the cwd");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("decide approve on git -C <main checkout> with a write is refused", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("main", "git -C {dir} reset --hard");
    try {
      assert.strictEqual(r.applied, false, "-C must not hide the write sub-command");
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("a mix of a scoped write and an unscoped write is refused", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("inner-wt", "git -C {dir} add file.txt; git -C {main} commit -m x");
    try {
      assert.strictEqual(r.applied, false, "every write must be scoped to a worktree");
    } finally { h.ext.deactivate(); }
  });

  it("decide approve on a git write in the nested clone's main checkout is still refused", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("inner", "git reset --hard");
    try {
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });

  it("decide approve on a git write in the workspace's main checkout is still refused", { timeout: 20000 }, async () => {
    const { h, r } = await decideGit("main", "git add -A");
    try {
      assert.strictEqual(r.applied, false);
      assert.match(r.result, /main checkout/i);
      assert.strictEqual(h.zoo.pressed.length, 0, "nothing was pressed");
    } finally { h.ext.deactivate(); }
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
