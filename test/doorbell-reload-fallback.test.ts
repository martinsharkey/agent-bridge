// v0.7.0 Part 0 (brief v070-front-end.md, lead review of 990b272): a failed
// doorbell swap must survive a window reload.
//
// The defect: a failed hot swap rolled back only in memory. The bad release
// stayed installed as the runtime's current version (updater.js apply(), the
// doorbell-swap-failed path), so on the next window reload
// resolveReleaseDir picked the bad folder and activate — which had no
// fallback — killed the doorbell.
//
// Both ends are fixed and tested here:
//   1. updater level: a failed swap rolls the runtime back (the bad release
//      folder leaves the runtime, the previous release is current again), so
//      the updater retries the tag later rather than treating the bad one as
//      installed;
//   2. extension level: activate falls back to the next newest release, then
//      to the shim's own folder, when start throws, and reports it the way
//      the swap path does;
//   3. a new doorbell that threw part-way through start is stopped, so none
//      of its listeners are left behind before the rollback restarts the old
//      one.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const { Updater, runtimeHome } = require(path.join(root, "extension", "updater.js"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- updater level: the failed swap rolls the runtime back -------------------

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
const SHIM_JS = "// the shim, unchanged between these releases\nmodule.exports = { activate() {}, deactivate() {} };\n";
const PKG = (version: string) => JSON.stringify({ name: "agent-bridge", version, contributes: { commands: [{ command: "agentBridge.status", title: "Status" }] } }, null, 2);
function release(work: string, version: string) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "extension.js"), SHIM_JS);
  fs.writeFileSync(path.join(work, "extension", "package.json"), PKG(version));
  fs.writeFileSync(path.join(work, "extension", "doorbell.js"), `// doorbell ${version}\nmodule.exports = { async start() {}, async stop() { return { seats: {} }; } };\n`);
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function originWith(first: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-p0-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, first);
  return { base, origin, work };
}
function workspace(originDir: string, version: string) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-p0-ws-"));
  const home = runtimeHome(ws, version);
  fs.mkdirSync(path.dirname(home), { recursive: true });
  git(ws, "clone", "-q", "--branch", `v${version}`, originDir, home);
  return { ws, home };
}
const okBuild: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];

function mkUpdater(home: string, ws: string, over: any = {}) {
  const broadcasts: string[] = [];
  const u = new Updater({
    home,
    build: okBuild,
    log: () => {},
    isIdle: () => true,
    workspaces: () => [ws],
    installVsix: async () => {},
    reload: async () => {},
    promptReload: async () => {},
    announce: () => {},
    broadcast: (text: string) => { broadcasts.push(text); },
    applyDoorbell: async () => ({ ok: false, reason: "start failed: broken doorbell" }),
    pollMs: 10,
    ...over,
  });
  return { u, broadcasts };
}

describe("v0.7.0 Part 0: a failed doorbell swap rolls the runtime back", () => {
  it("the bad release leaves the runtime; the previous release is current again", async () => {
    const { origin, work } = originWith("0.7.0");
    const { ws, home } = workspace(origin, "0.7.0");
    release(work, "0.7.1"); // same shim: the doorbell hot-swap path applies
    const { u, broadcasts } = mkUpdater(home, ws);
    const r = await u.check();
    assert.strictEqual(r.status, "doorbell-swap-failed", JSON.stringify(r));
    // The bad release folder is gone from the runtime (a reload can never
    // resolve it), and the previous release is still there.
    const runtime = path.join(ws, ".agent-bridge", "runtime");
    assert.ok(!fs.existsSync(path.join(runtime, "0.7.1")), "the bad release leaves the runtime");
    assert.ok(fs.existsSync(path.join(runtime, "0.7.0", "extension", "doorbell.js")), "the previous release is kept");
    // The runtime's current version is the previous release again: the
    // updater no longer treats the bad one as installed.
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(u.home, "package.json"), "utf8")).version, "0.7.0");
    assert.ok(broadcasts.some((t) => /^UPDATE FAILED/.test(t)), `UPDATE FAILED broadcast, got ${JSON.stringify(broadcasts)}`);
    // The next check retries the tag (it is not "up-to-date").
    const r2 = await u.check();
    assert.strictEqual(r2.status, "doorbell-swap-failed", `the failed release is retried, got ${JSON.stringify(r2)}`);
    assert.ok(!fs.existsSync(path.join(runtime, "0.7.1")), "the retried bad release leaves the runtime again");
  });
});

// --- extension level: activate falls back; a partial start is stopped ---------

/** A doorbell fake that records start/stop into `marker` (one line each). */
function fakeDoorbell(marker: string, throwInStart = false) {
  return [
    "const fs = require(\"node:fs\");",
    "module.exports = {",
    `  async start(ctx) { fs.appendFileSync(${JSON.stringify(marker)}, "started\\n");`,
    throwInStart ? "    throw new Error(\"broken doorbell\"); }," : "  },",
    `  async stop() { fs.appendFileSync(${JSON.stringify(marker)}, "stopped\\n"); return { seats: {} }; },`,
    "};",
    "",
  ].join("\n");
}
function runtimeExt(ws: string, version: string, doorbellJs: string) {
  const dir = path.join(ws, ".agent-bridge", "runtime", version, "extension");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doorbell.js"), doorbellJs);
}
const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");

describe("v0.7.0 Part 0: activate falls back when the newest release is broken", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first (copies mailbox.mjs into extension/)");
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

  function setup() {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-p0-ext-"));
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: [] } } }));
    const lines: string[] = [];
    const fakeVscode = {
      window: {
        createOutputChannel: () => ({ appendLine: (l: string) => { lines.push(l); } }),
        showInformationMessage: () => {},
        showWarningMessage: () => {},
      },
      workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
      extensions: { getExtension: () => undefined, all: [] },
      env: { appName: "IBM Bob - Insiders" },
      commands: { registerCommand: () => ({ dispose() {} }) },
    };
    current = { fakeVscode };
    return { ws, lines };
  }

  async function activate() {
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return ext;
  }

  it("a broken newest release at activation falls back to the previous release", { timeout: 20000 }, async () => {
    const { ws, lines } = setup();
    const good = path.join(ws, "good-marker");
    const bad = path.join(ws, "bad-marker");
    runtimeExt(ws, "0.7.0", fakeDoorbell(good));
    runtimeExt(ws, "0.7.1", fakeDoorbell(bad, true));
    const ext = await activate();
    try {
      // The previous release's doorbell is the one that started.
      assert.strictEqual(read(good), "started\n", "the previous release's doorbell started");
      // The broken one was stopped after its partial start: no listeners left behind.
      assert.strictEqual(read(bad), "started\nstopped\n", "the partially-started broken doorbell was stopped");
      // The fallback is reported the way the swap path does.
      assert.ok(lines.some((l) => /0\.7\.1.*failed|failed.*0\.7\.1/.test(l)), `the failure is reported:\n${lines.join("\n")}`);
      assert.ok(lines.some((l) => /doorbell loaded from .*0\.7\.0.*doorbell\.js/.test(l)), `the fallback release is named:\n${lines.join("\n")}`);
    } finally { ext.deactivate(); }
  });

  it("a reload after a failed swap (bad release still newest) starts the previous release", { timeout: 20000 }, async () => {
    // The defect scenario exactly: the failed swap left the bad release as the
    // newest runtime folder (fixed at the updater end, but activate must also
    // survive it). The reload starts the previous release's doorbell.
    const { ws } = setup();
    const good = path.join(ws, "good-marker");
    const bad = path.join(ws, "bad-marker");
    runtimeExt(ws, "0.7.0", fakeDoorbell(good));
    runtimeExt(ws, "0.7.1", fakeDoorbell(bad, true));
    const ext = await activate();
    try {
      assert.strictEqual(read(good), "started\n", "the reload started the previous release");
    } finally { ext.deactivate(); }
  });

  it("with every runtime release broken, activation falls back to the shim's own folder", { timeout: 20000 }, async () => {
    const { ws, lines } = setup();
    const bad = path.join(ws, "bad-marker");
    runtimeExt(ws, "0.7.1", fakeDoorbell(bad, true));
    const ext = await activate();
    try {
      // The real doorbell beside the shim (extension/doorbell.js) started.
      assert.ok(lines.some((l) => /doorbell loaded from /.test(l)), `a doorbell loaded:\n${lines.join("\n")}`);
      assert.ok(!lines.some((l) => /doorbell loaded from .*0\.7\.1/.test(l)), "the broken release was not the one loaded");
    } finally { ext.deactivate(); }
  });

  it("a doorbell that throws part-way through start is stopped before the rollback restarts the old one", { timeout: 20000 }, async () => {
    const { ws, lines } = setup();
    const good = path.join(ws, "good-marker");
    const bad = path.join(ws, "bad-marker");
    runtimeExt(ws, "0.7.0", fakeDoorbell(good));
    const ext = await activate();
    try {
      assert.strictEqual(read(good), "started\n");
      // A new release whose doorbell.js starts, then throws.
      const badRel = fs.mkdtempSync(path.join(os.tmpdir(), "ab-p0-bad-"));
      fs.writeFileSync(path.join(badRel, "doorbell.js"), fakeDoorbell(bad, true));
      const r = await ext._swapDoorbell(badRel);
      assert.strictEqual(r.ok, false, "the swap reports failure");
      assert.match(String(r.reason), /broken doorbell/);
      // The partially-started new doorbell was stopped (no listeners left behind)...
      assert.strictEqual(read(bad), "started\nstopped\n", "the partial start was stopped");
      // ...and the previous doorbell was restarted and keeps serving.
      assert.strictEqual(read(good), "started\nstopped\nstarted\n", "the previous doorbell restarted after the rollback");
    } finally { ext.deactivate(); }
  });
});
