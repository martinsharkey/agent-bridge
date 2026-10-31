// v0.7.0 Task 14 (#31): swap on update, rollback, reload only for shim
// changes. After a successful release swap the doorbell is hot-swapped
// (stop() -> new start(handover)) with NO window reload; a reload happens
// only when the shim itself changed (sha256 of extension/extension.js plus
// package.json contributes), and then only when every doorbell is idle AND
// no Claude Code seat is busy (seatBusy, Task 3). A failing new doorbell
// rolls back to the previous release and reports UPDATE FAILED.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const { Updater, runtimeHome, shimFingerprint } = require(path.join(root, "extension", "updater.js"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(25);
  }
}

// --- a real git origin whose releases carry a shim + doorbell ----------------

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
const SHIM_JS = "// the shim, unchanged between these releases\nmodule.exports = { activate() {}, deactivate() {} };\n";
const PKG = (version: string) => JSON.stringify({ name: "agent-bridge", version, contributes: { commands: [{ command: "agentBridge.status", title: "Status" }] } }, null, 2);
function release(work: string, version: string, shimJs = SHIM_JS) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "extension.js"), shimJs);
  fs.writeFileSync(path.join(work, "extension", "package.json"), PKG(version));
  fs.writeFileSync(path.join(work, "extension", "doorbell.js"), `// doorbell ${version}\nmodule.exports = { async start() {}, async stop() { return { seats: {} }; } };\n`);
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function originWith(first: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-shimupd-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, first);
  return { base, origin, work };
}
function workspace(originDir: string, version: string) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-shimupd-ws-"));
  const home = runtimeHome(ws, version);
  fs.mkdirSync(path.dirname(home), { recursive: true });
  git(ws, "clone", "-q", "--branch", `v${version}`, originDir, home);
  return { ws, home };
}
const okBuild: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];

function mkUpdater(home: string, ws: string, over: any = {}) {
  const events: string[] = [];
  const broadcasts: string[] = [];
  const u = new Updater({
    home,
    build: okBuild,
    log: () => {},
    isIdle: () => true,
    workspaces: () => [ws],
    installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
    reload: async (v: string) => { events.push(`reload ${v}`); },
    promptReload: async (v: string) => { events.push(`reload ${v}`); },
    announce: (v: string, from: string) => { events.push(`announce ${from}->${v}`); },
    broadcast: (text: string) => { broadcasts.push(text); },
    applyDoorbell: async (dir: string) => { events.push(`swap ${dir}`); return { ok: true }; },
    pollMs: 10,
    ...over,
  });
  return { u, events, broadcasts };
}

describe("v0.7.0 Task 14: swap on update (updater level)", () => {
  it("shimFingerprint: identical shims match; a changed extension.js or contributes does not", () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "ab-fp-"));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), "ab-fp-"));
    for (const d of [a, b]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "extension.js"), SHIM_JS);
      fs.writeFileSync(path.join(d, "package.json"), PKG("0.7.0"));
    }
    assert.strictEqual(shimFingerprint(a), shimFingerprint(b), "same shim + contributes -> same fingerprint");
    fs.writeFileSync(path.join(b, "extension.js"), SHIM_JS + "// changed\n");
    assert.notStrictEqual(shimFingerprint(a), shimFingerprint(b), "a changed extension.js changes the fingerprint");
    fs.writeFileSync(path.join(b, "extension.js"), SHIM_JS);
    fs.writeFileSync(path.join(b, "package.json"), PKG("0.7.0").replace("Status", "Show status"));
    assert.notStrictEqual(shimFingerprint(a), shimFingerprint(b), "a changed contributes changes the fingerprint");
    // A version-only bump (same shim, same contributes) does not.
    fs.writeFileSync(path.join(b, "package.json"), PKG("0.7.1"));
    assert.strictEqual(shimFingerprint(a), shimFingerprint(b), "a version-only bump keeps the fingerprint");
  });

  it("a doorbell-only release swaps with no reload call and no VSIX install", async () => {
    const { origin, work } = originWith("0.7.0");
    const { ws, home } = workspace(origin, "0.7.0");
    release(work, "0.7.1"); // same shim, same contributes: doorbell-only
    const { u, events } = mkUpdater(home, ws);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.strictEqual(r.reload, "doorbell-swap", "the update applied by swapping the doorbell");
    assert.deepStrictEqual(events, [`swap ${path.join(u.home, "extension")}`, "announce 0.7.0->v0.7.1"], JSON.stringify(events));
    assert.ok(!events.some((e) => e.startsWith("reload ")), "no window reload for a doorbell-only release");
    assert.ok(!events.some((e) => e.startsWith("install ")), "no VSIX install needed: the running shim loads the new doorbell");
    // The new release folder is the runtime's 0.7.1.
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(u.home, "package.json"), "utf8")).version, "0.7.1");
  });

  it("a failing new doorbell rolls back: UPDATE FAILED is broadcast and recorded for doctor", async () => {
    const { origin, work } = originWith("0.7.0");
    const { ws, home } = workspace(origin, "0.7.0");
    release(work, "0.7.1");
    const { u, broadcasts } = mkUpdater(home, ws, {
      applyDoorbell: async () => ({ ok: false, reason: "start failed: broken doorbell" }),
    });
    const r = await u.check();
    assert.strictEqual(r.status, "doorbell-swap-failed", JSON.stringify(r));
    assert.match(r.error, /broken doorbell/);
    assert.ok(broadcasts.some((t) => /^UPDATE FAILED/.test(t) && /0\.7\.1/.test(t)), `UPDATE FAILED broadcast, got ${JSON.stringify(broadcasts)}`);
    // Doctor reads the state file: a WARN naming the failure.
    const state = JSON.parse(fs.readFileSync(u.stateFile, "utf8"));
    assert.strictEqual(state.result, "WARN");
    assert.strictEqual(state.status, "doorbell-swap-failed");
    // The previous release's runtime folder is still there (the rollback source).
    assert.ok(fs.existsSync(path.join(ws, ".agent-bridge", "runtime", "0.7.0", "extension", "doorbell.js")), "previous release kept for rollback");
  });

  it("a shim change while a Claude seat is busy defers the reload until the Stop marker", async () => {
    const { origin, work } = originWith("0.7.0");
    const { ws, home } = workspace(origin, "0.7.0");
    release(work, "0.7.1", SHIM_JS + "// the shim changed\n");
    // The journal says a Claude Code seat is mid-turn (Task 3's busy marker).
    let claudeBusy = true;
    const { u, events } = mkUpdater(home, ws, {
      hookSeatsBusy: () => (claudeBusy ? ["claude"] : []),
      applyDoorbell: null, // no swap path: the shim changed, the VSIX+reload path applies
    });
    const checking = u.check();
    // While the Claude seat is busy, no reload happens... #83: poll for the
    // waiting-idle state instead of a fixed sleep — check() does real git work
    // (fetch, staging clone, reset) before waitIdle() ever writes the state
    // file, and that work can take longer than any fixed delay.
    await until(() => {
      try { return JSON.parse(fs.readFileSync(u.stateFile, "utf8")).status === "waiting-idle"; } catch { return false; }
    }, 20000);
    assert.ok(!events.some((e) => e.startsWith("reload ")), "no reload while a Claude seat is busy");
    assert.strictEqual(JSON.parse(fs.readFileSync(u.stateFile, "utf8")).status, "waiting-idle", "the wait is recorded for doctor");
    // ...the Stop marker lands (seatBusy turns false): the reload happens.
    claudeBusy = false;
    const r = await checking;
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(events.some((e) => e === "reload v0.7.1"), `reload after the Stop marker, got ${JSON.stringify(events)}`);
  });
});

// --- the shim's own rollback, against the fake host ---------------------------

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
  historyTs: Record<string, number> = {};
  configs: any[] = [];
  async startNewTask({ text }: { text: string; configuration?: any }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.configs.push({});
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "p", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

describe("v0.7.0 Task 14: the shim rolls a failed swap back", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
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

  async function start() {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-shimupd-ext-"));
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: [] } } }));
    const zoo = new FakeZoo();
    const lines: string[] = [];
    const fakeVscode = {
      window: {
        createOutputChannel: () => ({ appendLine: (l: string) => { lines.push(l); } }),
        showInformationMessage: () => {},
        showWarningMessage: () => {},
      },
      workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
      extensions: {
        getExtension: (id: string) => id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
        all: [],
      },
      env: { appName: "IBM Bob - Insiders" },
      commands: { registerCommand: () => ({ dispose() {} }) },
    };
    current = { fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ws, zoo, ext, mb, lines };
  }

  it("a broken new doorbell.js rolls back and the previous doorbell keeps serving", { timeout: 20000 }, async () => {
    const s = await start();
    try {
      const req = s.mb.sendMessage(s.ws, "claude", "zoo", "work across a failed swap");
      await until(() => s.zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(s.ws, ".agent-bridge", "inflight-zoo.json")));
      // A new release whose doorbell.js is broken.
      const bad = fs.mkdtempSync(path.join(os.tmpdir(), "ab-bad-rel-"));
      fs.writeFileSync(path.join(bad, "doorbell.js"), 'throw new Error("broken doorbell");\n');
      const r = await s.ext._swapDoorbell(bad);
      assert.strictEqual(r.ok, false, "the swap reports failure");
      assert.match(String(r.reason), /broken doorbell/);
      assert.ok(s.lines.some((l: string) => /doorbell rollback/.test(l)), `the rollback is logged:\n${s.lines.join("\n")}`);
      // The previous doorbell kept the in-flight request: it still replies once.
      s.zoo.say("task-1", "completion_result", "still serving after rollback");
      s.zoo.ask("task-1", "completion_result");
      await until(() => s.mb.transcript(s.ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = s.mb.transcript(s.ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `exactly one reply after the rollback, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "still serving after rollback");
    } finally { s.ext.deactivate(); }
  });
});
