// v0.7.7 release blockers in the doorbell (lead brief, round 5), driven
// through the real entry point — the shim's activate() with a fake editor
// and a fake Zoo Code, as test/v070-worker-commands.test.ts does:
//   - the doorbell-built updater re-reads the workspace policy on every
//     check (startUpdater passes policyGetter: () => mb.loadPolicy(ws)): with
//     updates.paused true the palette's check returns updates-paused without
//     fetching, and a policy change takes effect on the next check;
//   - #62: the worker command list is recorded and compared by ONE hash (the
//     effective list's), re-applied on every doorbell start (a reload drops
//     the worker's in-memory list), and skipped only within one doorbell
//     lifetime when that hash is unchanged.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { loadApprovedCommands, effectiveCommands } from "../server/src/policy.js";
import { checkCommandPolicy } from "../server/src/doctor.js";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  configs: any[] = [];
  async setConfiguration() {}
  async startNewTask({ text, configuration }: { text: string; configuration?: any }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.configs.push(configuration ?? {});
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

describe("v0.7.7: doorbell fixes", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  let home = "";
  before(() => {
    // The updater's live install: a real (empty) git repo with no remote, so
    // any fetch the updater attempts fails loudly instead of reaching out.
    home = path.join(mkdtemp("ab-v077-home-"), "bridge-home");
    fs.mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "-q", home]);
    process.env.AGENT_BRIDGE_HOME = home;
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
    const ws = mkdtemp("ab-v077-ws-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send", "decide"] } } }));
    const zoo = new FakeZoo();
    const commands: Record<string, (...a: any[]) => any> = {};
    const fakeVscode = {
      window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
      workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
      extensions: {
        getExtension: (id: string) =>
          id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
        all: [],
      },
      env: { appName: "IBM Bob - Insiders" },
      commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; } },
    };
    return { ws, zoo, fakeVscode, commands };
  }

  /** activate() the shim for `s` (a fresh require each time: a new doorbell lifetime). */
  async function activate(s: any) {
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return ext;
  }

  const writePolicy = (ws: string, policy: any) =>
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const originFetch = () => {
    try { return execFileSync("git", ["-C", home, "config", "--get", "remote.origin.fetch"], { encoding: "utf8" }).trim(); } catch { return ""; }
  };

  it("the doorbell-built updater honours updates.paused without fetching, and a policy change takes effect on the next check", async () => {
    const s = setup();
    writePolicy(s.ws, { updates: { paused: true } });
    const ext = await activate(s);
    try {
      const check = s.commands["agentBridge.checkForUpdates"];
      assert.ok(check, "the doorbell registered the update-check command");
      const r1 = await check();
      assert.strictEqual(r1.status, "updates-paused", JSON.stringify(r1));
      assert.strictEqual(originFetch(), "", "nothing ran against the install's remote (no fetch step started)");
      writePolicy(s.ws, { updates: { paused: false } });
      const r2 = await check();
      assert.notStrictEqual(r2.status, "updates-paused", `the policy change took effect on the next check: ${JSON.stringify(r2)}`);
      assert.strictEqual(r2.status, "error", "the unpaused check went on to the fetch (no origin here, so it fails)");
      assert.match(r2.error, /fetch/);
    } finally { ext.deactivate(); }
  });

  it("#62: the effective list is re-applied on every doorbell start, skipped only within one lifetime, recorded under its own hash", async () => {
    const s = setup();
    const wsCommands = { allow: ["node scripts/x.js"], deny: ["terraform apply"] };
    writePolicy(s.ws, { workers: { commands: wsCommands } });
    const mb = await import(pathToFileURL(mailboxPath).href);
    const eff = effectiveCommands(loadApprovedCommands(root), wsCommands);
    const effHash = createHash("sha256").update(JSON.stringify({ allow: eff.allow, deny: eff.deny })).digest("hex");
    const applied = { allowedCommands: eff.allow, deniedCommands: eff.deny };
    const finish = (n: number) => {
      s.zoo.say(`task-${n}`, "completion_result", "done");
      s.zoo.ask(`task-${n}`, "completion_result");
      s.zoo.stack = [];
      s.zoo.emit("taskCompleted", `task-${n}`);
    };
    let ext = await activate(s);
    try {
      mb.sendMessage(s.ws, "claude", "zoo", "first");
      await until(() => s.zoo.tasks.length === 1);
      assert.deepStrictEqual(s.zoo.configs[0], applied, "applied on the first task");
      const recorded = JSON.parse(fs.readFileSync(path.join(s.ws, ".agent-bridge", "applied-commands-zoo.json"), "utf8")).hash;
      assert.strictEqual(recorded, effHash, "the record holds the effective list's hash");
      finish(1);
      mb.sendMessage(s.ws, "claude", "zoo", "second");
      await until(() => s.zoo.tasks.length === 2);
      assert.deepStrictEqual(s.zoo.configs[1], {}, "unchanged within one doorbell lifetime: skipped");
      finish(2);
    } finally { ext.deactivate(); }
    // A new doorbell lifetime (a window reload drops the worker's in-memory
    // list): applied again although the record's hash is unchanged.
    ext = await activate(s);
    try {
      mb.sendMessage(s.ws, "claude", "zoo", "third");
      await until(() => s.zoo.tasks.length === 3);
      assert.deepStrictEqual(s.zoo.configs[2], applied, "re-applied on the new doorbell start");
      finish(3);
      mb.sendMessage(s.ws, "claude", "zoo", "fourth");
      await until(() => s.zoo.tasks.length === 4);
      assert.deepStrictEqual(s.zoo.configs[3], {}, "skipped again within the new lifetime");
    } finally { ext.deactivate(); }
  });

  // v0.7.7 round 6 (review, LOW, #62): the applied-commands record outlived
  // the reload, so doctor said "applied" between a reload and the next task.
  // Round 7: that state is normal until the worker's first task, so doctor
  // notes it as information (OK with an "info:" note), never a WARN.
  it("#62: after a doorbell start the record says the list needs re-applying, and doctor notes it (info, not WARN) until the next task applies it", async () => {
    const s = setup();
    writePolicy(s.ws, { workers: { commands: { allow: ["node scripts/x.js"], deny: ["terraform apply"] } } });
    const mb = await import(pathToFileURL(mailboxPath).href);
    const recordFile = path.join(s.ws, ".agent-bridge", "applied-commands-zoo.json");
    const finish = (n: number) => {
      s.zoo.say(`task-${n}`, "completion_result", "done");
      s.zoo.ask(`task-${n}`, "completion_result");
      s.zoo.stack = [];
      s.zoo.emit("taskCompleted", `task-${n}`);
    };
    let ext = await activate(s);
    try {
      mb.sendMessage(s.ws, "claude", "zoo", "first");
      await until(() => s.zoo.tasks.length === 1);
      await until(() => fs.existsSync(recordFile));
      assert.strictEqual(checkCommandPolicy(s.ws, root).status, "OK", "applied in this doorbell's lifetime");
      finish(1);
    } finally { ext.deactivate(); }
    ext = await activate(s); // a window reload: a new doorbell lifetime
    try {
      const rec = JSON.parse(fs.readFileSync(recordFile, "utf8"));
      assert.strictEqual(rec.appliedThisStart, false, `the record is marked for re-applying: ${JSON.stringify(rec)}`);
      const between = checkCommandPolicy(s.ws, root);
      assert.strictEqual(between.status, "OK", `normal between the reload and the next task: ${between.detail}`);
      assert.match(between.detail, /info: not yet applied to zoo since the doorbell started/, "doctor is truthful about it");
      mb.sendMessage(s.ws, "claude", "zoo", "second");
      await until(() => s.zoo.tasks.length === 2);
      await until(() => JSON.parse(fs.readFileSync(recordFile, "utf8")).appliedThisStart === true);
      const after = checkCommandPolicy(s.ws, root);
      assert.strictEqual(after.status, "OK", "applied again with the next task");
      assert.doesNotMatch(after.detail, /info:/, "the note is gone once applied");
    } finally { ext.deactivate(); }
  });

  // v0.7.7 round 6 (review, LOW): the palette message for an install above
  // the pin said the newest RELEASE was above the pin.
  it("the update-check palette message for above-pin names the installed version and what to do", () => {
    current = setup();
    const doorbell = require(path.join(root, "extension", "doorbell.js"));
    const msg = doorbell._updateCheckMessage?.({ status: "above-pin", current: "0.3.0", latest: "v0.3.0", pin: "0.2.0" }, "/home");
    assert.ok(msg, "above-pin has its own message");
    assert.match(msg, /installed 0\.3\.0 is above the policy runtime\.pin 0\.2\.0/i);
    assert.match(msg, /nothing (is )?staged/i);
    assert.match(msg, /set the pin to 0\.3\.0 or remove it/i);
    assert.doesNotMatch(msg, /Newest release/);
  });
});
