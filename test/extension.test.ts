import { fileURLToPath, pathToFileURL } from "node:url";
// Exercises extension/extension.js against a fake `vscode` module and a fake
// Zoo API (an EventEmitter with startNewTask/sendMessage/getCurrentTaskStack).
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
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

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  /** Task id -> result text, standing in for Zoo's task history (getTaskHistoryItem). */
  history: Record<string, string> = {};
  /** Task id -> last-active time (ms) of its history record; defaults to now. */
  historyTs: Record<string, number> = {};
  /** The configuration passed with each startNewTask (#62). */
  configs: any[] = [];
  setConfigurationCalls = 0;
  async setConfiguration() { this.setConfigurationCalls++; }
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
  // Observed on the real API (docs/zoo-api-observed.md O6): task ids that exist.
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  // Observed on the real API (O7): a task-history record; the bridge reads
  // item.lastResult for the completion text when present.
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: this.historyTs[id] ?? Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

function setup() {
  const ws = mkdtemp("ab-ext-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  const commands: Record<string, () => any> = {};
  const infos: string[] = [];
  const fakeVscode = {
    window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: (m: string) => { infos.push(m); } },
    workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
      all: [],
    },
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; } },
  };
  return { ws, zoo, fakeVscode, commands, infos };
}

describe("agent-bridge extension (fake Zoo)", () => {
  let origLoad: any;
  let current: any;
  // The updater keeps its state next to its home: never the real one in a test.
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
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

  async function start() {
    current = setup();
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  // --- #45: a seat must never be blocked for good after a reload ---------------
  async function startPrepared(prepare: (s: any, mb: any) => void) {
    const s = setup();
    const mb = await import(pathToFileURL(mailboxPath).href);
    prepare(s, mb);
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return { ...s, ext, mb };
  }
  // A request that was in flight before the reload: sent, picked up (acked), persisted.
  function inflightBefore(s: any, mb: any, taskId: string) {
    const req = mb.sendMessage(s.ws, "claude", "zoo", "work started before the reload");
    mb.readInbox(s.ws, "zoo", { ack: true });
    fs.writeFileSync(path.join(s.ws, ".agent-bridge", "inflight-zoo.json"), JSON.stringify({ msgId: req.id, from: "claude", taskId, startedAt: Date.now() - 120000 }));
    return req;
  }
  const replyTo = (mb: any, ws: string, id: string) => mb.transcript(ws, 200).find((m: any) => m.replyTo === id);

  it("#45: an in-flight request whose task the host restored but is not running is released, and new work is delivered", async () => {
    let req: any;
    const { ws, zoo, ext, mb } = await startPrepared((s, mb) => {
      req = inflightBefore(s, mb, "task-old");
      s.zoo.stack = ["task-old"];
      s.zoo.history["task-old"] = "";
      s.zoo.historyTs["task-old"] = Date.now() - 60000; // last active before this window started
    });
    try {
      await until(() => !!replyTo(mb, ws, req.id));
      assert.match(replyTo(mb, ws, req.id).body, /^INTERRUPTED: /);
      mb.sendMessage(ws, "claude", "zoo", "new work after the reload");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /new work after the reload/);
    } finally { ext.deactivate(); }
  });

  it("#45: an in-flight request whose history the host cannot report, and whose task is not open, never blocks the seat", async () => {
    let req: any;
    const { ws, zoo, ext, mb } = await startPrepared((s, mb) => {
      req = inflightBefore(s, mb, "task-gone");
      (s.zoo as any).isTaskInHistory = undefined;
      (s.zoo as any).getTaskHistoryItem = undefined;
    });
    try {
      await until(() => !!replyTo(mb, ws, req.id));
      assert.match(replyTo(mb, ws, req.id).body, /^INTERRUPTED: .*cannot say whether it finished/);
      mb.sendMessage(ws, "claude", "zoo", "next job");
      await until(() => zoo.tasks.length === 1);
    } finally { ext.deactivate(); }
  });

  it("#45: a task restored into the panel that is not running does not block a queued request; the requester is told it was set aside", async () => {
    const { ws, zoo, ext, mb } = await startPrepared((s, mb) => {
      s.zoo.stack = ["task-panel"];
      s.zoo.history["task-panel"] = "";
      s.zoo.historyTs["task-panel"] = Date.now() - 60000;
      mb.sendMessage(s.ws, "claude", "zoo", "queued while the panel shows a restored task");
    });
    try {
      await until(() => zoo.tasks.length === 1);
      await until(() => mb.transcript(ws, 200).some((m: any) => m.subject === "progress" && /task-panel/.test(m.body) && /set aside/.test(m.body)));
    } finally { ext.deactivate(); }
  });

  it("#45: a restored task that shows activity after activation is never evicted; the seat reports waiting", async () => {
    const prevBeat = process.env.AGENT_BRIDGE_BEAT_MS;
    process.env.AGENT_BRIDGE_BEAT_MS = "200";
    const { ws, zoo, ext, mb } = await startPrepared((s, mb) => {
      s.zoo.stack = ["task-live"];
      s.zoo.history["task-live"] = "";
      s.zoo.historyTs["task-live"] = Date.now() - 60000;
    });
    try {
      zoo.emit("taskActive", "task-live"); // the owner is working in it
      mb.sendMessage(ws, "claude", "zoo", "must wait");
      await sleep(1500);
      assert.strictEqual(zoo.tasks.length, 0, "the live task was not evicted");
      const seat = mb.listAgents(ws).find((a: any) => a.name === "zoo");
      assert.match(seat.inbox, /^waiting: host task task-live open/);
      assert.strictEqual(seat.beatEveryMs, 200);
      assert.strictEqual(seat.stale, false);
    } finally {
      ext.deactivate();
      if (prevBeat === undefined) delete process.env.AGENT_BRIDGE_BEAT_MS; else process.env.AGENT_BRIDGE_BEAT_MS = prevBeat;
    }
  });

  it("#45: a seat that misses its own heartbeats is listed as stale, without any per-host timeout", async () => {
    const s = setup();
    const mb = await import(pathToFileURL(mailboxPath).href);
    mb.heartbeat(s.ws, "zoo", { beatEveryMs: 1000, inbox: "attached" });
    const file = path.join(s.ws, ".agent-bridge", "agents", "zoo.json");
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.strictEqual(mb.listAgents(s.ws).find((a: any) => a.name === "zoo").stale, false);
    rec.lastSeen = new Date(Date.now() - 4000).toISOString(); // missed 4 of its own 1 s beats
    fs.writeFileSync(file, JSON.stringify(rec));
    assert.strictEqual(mb.listAgents(s.ws).find((a: any) => a.name === "zoo").stale, true);
    delete rec.beatEveryMs; // a seat that never declared a beat is never judged stale
    fs.writeFileSync(file, JSON.stringify(rec));
    assert.strictEqual(mb.listAgents(s.ws).find((a: any) => a.name === "zoo").stale, false);
  });

  // --- #62: the owner's approved command lists reach the host ------------------
  const writePolicy = (ws: string, policy: any) =>
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const finishTask = async (zoo: any, n: number) => {
    zoo.say(`task-${n}`, "completion_result", "done");
    zoo.ask(`task-${n}`, "completion_result");
    zoo.stack = [];
    zoo.emit("taskCompleted", `task-${n}`);
  };

  it("#62: the owner's command lists are applied with the next task, once, without touching the provider profile", async () => {
    // v070: what reaches the host is the EFFECTIVE list — the approved shared
    // list merged with the workspace's own additions — and only in a
    // workspace whose bridge provides decide (rulebook §1).
    const lists = { allow: ["git status"], deny: [] };
    // The real shared approved list, loaded the way the doorbell loads it.
    const shared = JSON.parse(fs.readFileSync(path.join(root, "rules", "worker-commands.json"), "utf8"));
    const { ws, zoo, ext, mb } = await startPrepared((s) => {
      fs.mkdirSync(path.join(s.ws, ".agent-bridge"), { recursive: true });
      // rulebook §1: the lists apply only where the bridge provides decide
      const cfgPath = path.join(s.ws, ".roo", "mcp.json");
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfg.mcpServers["agent-bridge"].alwaysAllow = [...cfg.mcpServers["agent-bridge"].alwaysAllow, "decide"];
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      writePolicy(s.ws, { workers: { commands: lists } });
    });
    const expectedEff = { allowedCommands: [...shared.allow], deniedCommands: [...shared.deny] };
    try {
      mb.sendMessage(ws, "claude", "zoo", "first");
      await until(() => zoo.tasks.length === 1);
      assert.deepStrictEqual(zoo.configs[0], expectedEff);
      assert.strictEqual(zoo.setConfigurationCalls, 0, "setConfiguration (which re-saves the provider profile) is never used");
      await until(() => mb.transcript(ws, 200).some((m: any) => m.subject === "command-policy"));
      await finishTask(zoo, 1);
      mb.sendMessage(ws, "claude", "zoo", "second");
      await until(() => zoo.tasks.length === 2);
      assert.deepStrictEqual(zoo.configs[1], {}, "unchanged lists are not re-applied");
      await finishTask(zoo, 2);
      writePolicy(ws, { workers: { commands: { allow: ["node scripts/y.js"], deny: ["terraform apply"] } } });
      mb.sendMessage(ws, "claude", "zoo", "third");
      await until(() => zoo.tasks.length === 3);
      assert.deepStrictEqual(
        zoo.configs[2],
        { allowedCommands: [...shared.allow, "node scripts/y.js"], deniedCommands: [...shared.deny, "terraform apply"] },
        "changed lists are re-applied as the merged effective list"
      );
    } finally { ext.deactivate(); }
  });

  it("#62: with no command lists, or an invalid policy, nothing is applied", async () => {
    const { ws, zoo, ext, mb } = await startPrepared((s) => {
      fs.mkdirSync(path.join(s.ws, ".agent-bridge"), { recursive: true });
      writePolicy(s.ws, { workers: { commands: { allow: ["npm test\nrm -rf /"], deny: [] } } });
    });
    try {
      mb.sendMessage(ws, "claude", "zoo", "one");
      await until(() => zoo.tasks.length === 1);
      assert.deepStrictEqual(zoo.configs[0], {}, "an invalid policy applies nothing");
      await finishTask(zoo, 1);
      writePolicy(ws, { workers: { git: "none" } });
      mb.sendMessage(ws, "claude", "zoo", "two");
      await until(() => zoo.tasks.length === 2);
      assert.deepStrictEqual(zoo.configs[1], {}, "no command lists, nothing applied");
    } finally { ext.deactivate(); }
  });

  it("one Zoo installed gives one doorbell even when VS Code reports its id in mixed case (v0.6.1)", async () => {
    // Observed 2026-10-26 on v0.6.0: the registry id is lower-case, VS Code's
    // extension id is "ZooCodeOrganization.zoo-code"; getExtension() matches
    // case-insensitively and extensions.all lists the same extension, so the
    // case-sensitive duplicate check made two doorbells for one Zoo.
    const s = setup();
    const lines: string[] = [];
    s.fakeVscode.window.createOutputChannel = () => ({ appendLine: (l: string) => { lines.push(l); } });
    const zooExt = { id: "ZooCodeOrganization.zoo-code", isActive: true, exports: s.zoo, packageJSON: { displayName: "Zoo Code", version: "3.91.100666" } };
    s.fakeVscode.extensions.getExtension = (id: string) => (id.toLowerCase() === zooExt.id.toLowerCase() ? zooExt : undefined);
    (s.fakeVscode.extensions as any).all = [zooExt];
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    try {
      const mb = await import(pathToFileURL(mailboxPath).href);
      assert.strictEqual(lines.filter((l) => l.startsWith("Using agent extension:")).length, 1, lines.join("\n"));
      assert.ok(lines.some((l) => /\(1 doorbell\(s\)/.test(l)), lines.join("\n"));
      const ups = mb.transcript(s.ws, 50).filter((m: any) => m.subject === "bridge-up");
      assert.strictEqual(ups.length, 1, "exactly one BRIDGE UP");
    } finally { ext.deactivate(); }
  });

  it("restores bridge tools to Zoo's alwaysAllow on start", async () => {
    const { ws, ext } = await start();
    try {
      const allow = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].alwaysAllow;
      for (const t of ["reply", "wait_for_messages", "discover", "whoami", "send"]) assert.ok(allow.includes(t), `missing ${t}`);
    } finally { ext.deactivate(); }
  });

  it("sends exactly one reply when Zoo also calls the reply tool itself", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "do a thing");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /do NOT call the agent-bridge reply tool/);
      mb.replyTo(ws, "zoo", req.id, "answer via reply tool"); // Zoo answered through MCP anyway
      zoo.say("task-1", "completion_result", "answer via completion");
      zoo.ask("task-1", "completion_result");
      await sleep(300);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `expected 1 reply, got ${replies.length}`);
    } finally { ext.deactivate(); }
  });

  it("replies with the completion result when Zoo did not reply itself", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "another thing");
      await until(() => zoo.tasks.length === 1);
      zoo.say("task-1", "completion_result", "the result");
      zoo.ask("task-1", "completion_result");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.replyTo === req.id));
      assert.strictEqual(mb.transcript(ws, 50).find((m: any) => m.replyTo === req.id).body, "the result");
    } finally { ext.deactivate(); }
  });

  it("builds the doorbell preamble from workspace policy (F7a)", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(
        path.join(ws, ".agent-bridge", "policy.json"),
        JSON.stringify({ workspace: "agenticsquadtemplate", handles: { claude: "bob-briefcase", zoo: "bob-briefcase/zoo" }, workers: { git: "commit-only", shell: "plain-only" }, lead: "claude" })
      );
      mb.sendMessage(ws, "claude", "zoo", "commit the fix");
      await until(() => zoo.tasks.length === 1);
      const text = zoo.tasks[0];
      assert.match(text, /Plain commands only: no pipes, no &&, no 2>&1\./);
      assert.match(text, /You may commit \(git add\/commit\) as bob-briefcase\/zoo; never push, merge, tag or rewrite history\./);
      assert.match(text, /Your handle is bob-briefcase\/zoo; sign commits and posts with it\./);
      assert.doesNotMatch(text, /Do not run git\./);
    } finally { ext.deactivate(); }
  });

  it("with no policy file the preamble is the default instruction, with no git ban (F7a; owner 26 Oct 2026)", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "zoo", "plain request");
      await until(() => zoo.tasks.length === 1);
      const text = zoo.tasks[0];
      assert.ok(text.includes("Work on your own branch or worktree, never main"), text);
      assert.doesNotMatch(text, /Do not run git/);
    } finally { ext.deactivate(); }
  });

  it("never turns a broadcast into a Zoo task", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "*", "CR-0001 raised; claude applies it");
      await sleep(1500);
      assert.strictEqual(zoo.tasks.length, 0, "a broadcast is information, not a request to zoo");
      assert.strictEqual(mb.readInbox(ws, "zoo").length, 0, "it is marked read so it is not reconsidered");
      mb.sendMessage(ws, "claude", "zoo", "now a real request");
      await until(() => zoo.tasks.length === 1);
    } finally { ext.deactivate(); }
  });

  it("tells Zoo who it is, and that the requester is someone else", async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      mb.sendMessage(ws, "claude", "zoo", "apply the change");
      await until(() => zoo.tasks.length === 1);
      const text = zoo.tasks[0];
      assert.match(text, /You are seat `zoo` on agent-bridge: Zoo Code \(zoocodeorganization\.zoo-code 3\.83\.1\) running in IBM Bob - Insiders, model openai\/glm-5-3 \(detected/);
      assert.match(text, /Act only as zoo/);
      assert.match(text, /claude is another agent, not you/);
      const seat = mb.listAgents(ws).find((a: any) => a.name === "zoo");
      assert.strictEqual(seat.product, "Zoo Code");
      assert.strictEqual(seat.llm, "openai/glm-5-3");
    } finally { ext.deactivate(); }
  });

  it("alerts the requester when Zoo waits on the user (taskInteractive) for >20 s", { timeout: 40000 }, async () => {
    const { ws, zoo, ext, mb } = await start();
    try {
      const req = mb.sendMessage(ws, "claude", "zoo", "needs an mcp tool");
      await until(() => zoo.tasks.length === 1);
      zoo.ask("task-1", "use_mcp_server", '{"toolName":"export_evidence_pack"}');
      zoo.emit("taskInteractive", "task-1");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "zoo-approval"), 30000);
      const alert = mb.transcript(ws, 50).filter((m: any) => m.subject === "zoo-approval");
      assert.strictEqual(alert.length, 1);
      assert.strictEqual(alert[0].to, "claude");
      assert.match(alert[0].body, /use_mcp_server/);
      assert.match(alert[0].body, new RegExp(req.id));
    } finally { ext.deactivate(); }
  });

  // --- reload / restart recovery -------------------------------------------
  //
  // A window reload kills the extension host: `current` is gone, but Zoo (in
  // this window) keeps its task. The in-flight file bridges the two lives.

  it("persists the in-flight request, so a reload mid-task still gets exactly one reply", { timeout: 20000 }, async () => {
    // Life 1: request arrives, Zoo task starts, window "reloads" (deactivate).
    const s1 = await start();
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "survive a reload");
    await until(() => s1.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")));
    const saved = JSON.parse(fs.readFileSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
    assert.strictEqual(saved.msgId, req.id);
    assert.strictEqual(saved.from, "claude");
    assert.strictEqual(saved.taskId, "task-1");
    assert.ok(saved.startedAt);
    s1.zoo.stack = []; // reload: Zoo's task stack is reloaded away with the host
    s1.ext.deactivate();
    // Life 2: same workspace, fresh activation. Zoo re-registers the surviving
    // task in its stack, as the real sidebar does after a reload. Zoo finishes
    // the task now.
    s1.zoo.stack = ["task-1"];
    current = { ws: s1.ws, zoo: s1.zoo, fakeVscode: s1.fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext2 = require(extPath);
    const subs: any[] = [];
    await ext2.activate({ subscriptions: subs });
    const mb2 = await import(pathToFileURL(mailboxPath).href);
    try {
      s1.zoo.say("task-1", "completion_result", "result after reload");
      s1.zoo.ask("task-1", "completion_result");
      await until(() => mb2.transcript(s1.ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = mb2.transcript(s1.ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `expected exactly 1 reply, got ${replies.length}`);
      assert.strictEqual(replies[0].body, "result after reload");
      assert.ok(!fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")), "inflight file removed after reply");
    } finally { ext2.deactivate(); }
  });

  it("replies when Zoo finished the task while the bridge was down (result readable)", { timeout: 20000 }, async () => {
    // Life 1: task in flight, reload happens.
    const s1 = await start();
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "finish during restart");
    await until(() => s1.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")));
    s1.zoo.stack = [];
    s1.ext.deactivate();
    // While the bridge is down, Zoo finishes and parks the result in its history.
    s1.zoo.history["task-1"] = "finished while down";
    // Life 2: activation sees the inflight file and Zoo's history, not events.
    current = { ws: s1.ws, zoo: s1.zoo, fakeVscode: s1.fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext2 = require(extPath);
    const subs: any[] = [];
    await ext2.activate({ subscriptions: subs });
    const mb2 = await import(pathToFileURL(mailboxPath).href);
    try {
      await until(() => mb2.transcript(s1.ws, 50).some((m: any) => m.replyTo === req.id));
      await sleep(300);
      const replies = mb2.transcript(s1.ws, 50).filter((m: any) => m.replyTo === req.id);
      assert.strictEqual(replies.length, 1, `expected exactly 1 reply, got ${replies.length}`);
      assert.ok(/finished while down|Zoo finished task task-1 while the bridge was restarting/.test(replies[0].body), `unexpected reply: ${replies[0].body}`);
      assert.ok(!fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")), "inflight file removed after reply");
    } finally { ext2.deactivate(); }
  });

  it("v0.7.0 (#31): a finished-but-unreadable result auto-resumes instead of a fallback reply", { timeout: 20000 }, async () => {
    // The v0.7.0 stage-1 spec supersedes the v0.6.x fallback-reply contract:
    // a task whose result cannot be read is treated as unfinished and
    // restarted once from the journal summary, with a RESUMED note. (The
    // readable-result case still replies; see the test above.)
    const s1 = await start();
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "unreadable result");
    await until(() => s1.zoo.tasks.length === 1);
    await until(() => fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")));
    s1.zoo.stack = [];
    s1.ext.deactivate();
    // Task finished while down, but its result text is gone from history.
    s1.zoo.history["task-1"] = "";
    current = { ws: s1.ws, zoo: s1.zoo, fakeVscode: s1.fakeVscode };
    delete require.cache[require.resolve(extPath)];
    const ext2 = require(extPath);
    const subs: any[] = [];
    await ext2.activate({ subscriptions: subs });
    const mb2 = await import(pathToFileURL(mailboxPath).href);
    try {
      // The unfinished request restarts once from the journal summary.
      await until(() => s1.zoo.tasks.length === 2, 12000);
      assert.match(s1.zoo.tasks[1], /You were interrupted; continue from here\./, "the new task begins with the interruption note");
      await sleep(2500);
      assert.strictEqual(s1.zoo.tasks.length, 2, "restarted exactly once");
      const resumed = mb2.transcript(s1.ws, 50).filter((m: any) => m.subject === "resumed");
      assert.strictEqual(resumed.length, 1, `one RESUMED note (got ${resumed.length})`);
      assert.match(resumed[0].body, new RegExp(`RESUMED ${req.id}`), "the note names the message id");
      assert.ok(!mb2.transcript(s1.ws, 50).some((m: any) => m.replyTo === req.id && /finished task task-1 while the bridge was restarting/.test(m.body)), "no fallback reply: the request continues instead");
      assert.ok(fs.existsSync(path.join(s1.ws, ".agent-bridge", "inflight-zoo.json")), "the resumed task is tracked in-flight");
    } finally { ext2.deactivate(); }
  });

  it("isIdle is false while the host task stack is open, even with no bridge request (E2)", { timeout: 20000 }, async () => {
    const s1 = await start();
    try {
      // The owner started a Zoo task himself: the host stack is open, no
      // bridge request in flight. The doorbell must not be idle.
      s1.zoo.stack = ["task-owner"];
      await until(() => s1.infos.some((m: string) => /working: zoo/.test(m)) || s1.commands["agentBridge.status"]);
      s1.commands["agentBridge.status"]();
      await until(() => s1.infos.some((m: string) => /working: zoo/.test(m)));
      assert.ok(s1.infos.some((m: string) => /working: zoo/.test(m)), `status must report zoo busy while the host stack is open, got ${JSON.stringify(s1.infos)}`);
      // The stack empties: the doorbell is idle again (updater may reload).
      s1.infos.length = 0;
      s1.zoo.stack = [];
      await sleep(1200);
      s1.commands["agentBridge.status"]();
      await until(() => s1.infos.some((m: string) => /all doorbells idle/.test(m)));
    } finally { s1.ext.deactivate(); }
  });

  it("deletes a stale inflight file when starting the Zoo task fails, and tells the requester", { timeout: 20000 }, async () => {
    const s1 = await start();
    // A leftover inflight file from a previous life, plus a startNewTask that fails.
    const stale = path.join(s1.ws, ".agent-bridge", "inflight-zoo.json");
    const old = s1.mb.sendMessage(s1.ws, "claude", "zoo", "old orphaned request");
    fs.writeFileSync(stale, JSON.stringify({ msgId: old.id, from: "claude", taskId: "task-999", startedAt: Date.now() }));
    s1.zoo.startNewTask = async () => { throw new Error("boom"); };
    const req = s1.mb.sendMessage(s1.ws, "claude", "zoo", "will fail");
    try {
      await until(() => !fs.existsSync(stale), 10000);
      // The failed request itself is answered with an ERROR reply.
      await until(() => s1.mb.transcript(s1.ws, 50).some((m: any) => m.replyTo === req.id && /^ERROR:/.test(m.body)));
    } finally { s1.ext.deactivate(); }
  });
});
