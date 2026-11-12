// v0.7.0 stage 1, Task 6 (#31): auto-resume. On a reload with the host task
// gone and the request unfinished, the doorbell starts a NEW host task whose
// text begins with the resume summary + "You were interrupted; continue from
// here.", sends one RESUMED <message id> note (subject resumed), restarts
// exactly once, waits when the host stack is busy with an owner task, and
// session-start prints the seat's open goal.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tsxLoaderArgs } from "./fixtures/tsx-loader.ts";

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

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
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
  cancelCurrentTask() { this.stack = []; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
}

function setup() {
  const ws = mkdtemp("ab-ar-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  };
  return { ws, zoo, fakeVscode };
}

describe("auto-resume: an interrupted request restarts from its summary (Task 6)", () => {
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

  async function start(reuseWs?: string) {
    // The reload keeps the WORKSPACE (its mailbox, journal and inflight file)
    // but the fake host starts fresh — the same state a real reload produces.
    if (reuseWs) {
      const zoo = new FakeZoo();
      current = {
        ws: reuseWs,
        zoo,
        fakeVscode: {
          window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {}, showWarningMessage: () => {} },
          workspace: { workspaceFolders: [{ uri: { fsPath: reuseWs } }] },
          extensions: {
            getExtension: (id: string) =>
              id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.1" } } : undefined,
            all: [],
          },
          env: { appName: "IBM Bob - Insiders" },
          commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
        },
      };
    } else {
      current = setup();
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  it("a reload with the host task gone and the request unfinished: ONE new task beginning with the summary, one RESUMED note, nothing re-run", { timeout: 25000 }, async () => {
    // First life: the request starts and journals its goal and a step.
    const first = await start();
    const { ws, zoo, mb } = first;
    const req = mb.sendMessage(ws, "claude", "zoo", "build the thing");
    await until(() => zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
    await sleep(1200); // the step is journalled
    first.ext.deactivate();
    // The host task is GONE after the reload (not in the stack, not finished:
    // no completion was ever emitted).
    zoo.stack = [];
    zoo.tasks = []; // the new life's FakeZoo counts fresh
    // Second life: the same window reloads — same workspace, fresh host.
    const second = await start(ws);
    try {
      const zoo2 = second.zoo;
      await until(() => zoo2.tasks.length === 1, 12000);
      const text = zoo2.tasks[0];
      // #151 (v0.7.12): the resume is the interruption note, then the request
      // envelope's text — the exact prompt the task started with, intact —
      // then the journal progress.
      assert.match(text, /You were interrupted; continue from here\./, "the new task begins with the interruption note");
      assert.match(text, /build the thing/, "the original goal text is in the resume");
      const envelope = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "requests", `${req.id}.json`), "utf8"));
      assert.ok(text.includes(envelope.text), "the envelope text is contained in full, byte for byte");
      await sleep(2500); // no second restart
      assert.strictEqual(zoo2.tasks.length, 1, "restarted exactly once");
      // One RESUMED note, subject resumed, naming the message.
      const resumed = mb.transcript(ws, 50).filter((m: any) => m.subject === "resumed");
      assert.strictEqual(resumed.length, 1, `one RESUMED note (got ${resumed.length})`);
      assert.match(resumed[0].body, new RegExp(`RESUMED ${req.id}`), "the note names the message id");
    } finally { second.ext.deactivate(); }
  });

  it("session-start prints the seat's open goal from its journal", () => {
    const w = mkdtemp("ab-ar-cli-");
    fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
    fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "ar" }));
    // A journal with an open goal for the seat the CLI takes.
    fs.mkdirSync(path.join(w, ".agent-bridge", "journal"), { recursive: true });
    const { execFileSync: _unused } = { execFileSync };
    // Build the entry through the journal module for a valid chain.
    const out = execFileSync(process.execPath, [...tsxLoaderArgs(), "-e", `
      const { pathToFileURL } = require("node:url");
      import(pathToFileURL(${JSON.stringify(path.join(root, "server", "src", "journal.ts"))}).href).then((m) => {
        m.appendJournal(${JSON.stringify(w)}, "zoo", { kind: "goal", task: "t-open", text: "finish the proposal", source: "bridge" });
      });
    `], { cwd: root, encoding: "utf8" });
    // A clean env for the child CLI: the test process's AGENT_BRIDGE_HOME
    // (a temp home with no build) must not leak into it.
    const env = { ...process.env, AGENT_BRIDGE_NAME: "zoo" } as Record<string, string>;
    delete env.AGENT_BRIDGE_HOME;
    const out2 = execFileSync(process.execPath, [cli, "--workspace", w, "session-start"], { encoding: "utf8", env });
    assert.match(out2, /finish the proposal/, "the open goal appears in session-start");
  });
});
