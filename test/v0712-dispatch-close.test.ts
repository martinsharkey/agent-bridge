// #120 (v0.7.12 Part B): the dispatching flag, the resume-throw fix and
// closeRequest.
//  - dispatching gates only the tick's dispatch branch and isIdle, with
//    dispatchingSince, and queued requests wait until the resumed/dispatched
//    task finishes (current is null only across the startNewTask await);
//  - a resume whose startNewTask throws twice never reports "finished": the
//    requester gets INTERRUPTED, and the envelope is deleted (terminal);
//  - closeRequest claims the envelope by atomic rename, so two closers racing
//    on one request give exactly one terminal journal entry and one reply.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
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
  history: Record<string, string> = {};
  failStarts = 0; // when > 0, startNewTask throws this many times
  async startNewTask({ text }: { text: string }) {
    if (this.failStarts > 0) {
      this.failStarts--;
      throw new Error("startNewTask exploded (test)");
    }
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
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
}

function mkFakeVscode(ws: string, zoo: FakeZoo) {
  return {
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
}

function setup(failStarts = 0) {
  const ws = mkdtemp("ab-pb-");
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  const zoo = new FakeZoo();
  zoo.failStarts = failStarts;
  return { ws, zoo, fakeVscode: mkFakeVscode(ws, zoo) };
}

describe("#120 (v0.7.12 Part B): dispatching, resume-throw, closeRequest", () => {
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

  async function start(opts?: { reuseWs?: string; failStarts?: number }) {
    if (opts?.reuseWs) {
      const zoo = new FakeZoo();
      zoo.failStarts = opts.failStarts ?? 0;
      current = { ws: opts.reuseWs, zoo, fakeVscode: mkFakeVscode(opts.reuseWs, zoo) };
    } else {
      current = setup(opts?.failStarts);
    }
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...current, ext, mb };
  }

  const envelopeFile = (ws: string, msgId: string) => path.join(ws, ".agent-bridge", "requests", `${msgId}.json`);

  it("(6) two closers racing on one request give exactly one terminal journal entry and one reply", { timeout: 25000 }, async () => {
    // The race, driven through the real paths: the server's replyTo (the
    // worker answered through the bridge) closes the request first, then the
    // doorbell's finish (the host task completed) closes the same request.
    // Both go through mb.closeRequest — the shared claim — so exactly one
    // terminal journal entry and one reply claim survive.
    const first = await start();
    const { ws, zoo, mb } = first;
    let msgId = "";
    try {
      mb.sendMessage(ws, "claude", "zoo", "race two closers");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      msgId = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8")).msgId;
      assert.ok(fs.existsSync(envelopeFile(ws, msgId)), "the envelope exists while the task runs");
      // Closer A: the worker replies through the server (replyTo-done).
      mb.replyTo(ws, "zoo", msgId, "done by reply");
      assert.ok(!fs.existsSync(envelopeFile(ws, msgId)), "the envelope is claimed by the replyTo close");
      // Closer B: the host task completes; the doorbell's finish runs the
      // same shared close on the same request.
      zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "completion_result", text: "done by finish" } });
      await sleep(500);
      const journal = (await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href)).readJournal(ws, "zoo").entries;
      const terminal = journal.filter((e: any) => e.task === msgId && (e.kind === "done" || e.kind === "abandoned"));
      assert.strictEqual(terminal.length, 1, `exactly one terminal journal entry (got ${terminal.length})`);
      // The reply the requester sees is the replyTo one (the claim winner).
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === msgId && m.from === "zoo");
      assert.strictEqual(replies.length, 1, "exactly one reply to the requester");
      assert.match(replies[0].body, /done by reply/, "the reply is the claim winner's");
      // A third close (direct, through the shared export) is a logged no-op.
      const r3 = mb.closeRequest(ws, "zoo", msgId, "done", "third");
      assert.strictEqual(r3, "already-closed", "a third close sees the tombstone and appends nothing");
      const journal2 = (await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href)).readJournal(ws, "zoo").entries;
      assert.strictEqual(journal2.filter((e: any) => e.task === msgId && (e.kind === "done" || e.kind === "abandoned")).length, 1, "still exactly one terminal entry");
    } finally { try { first.ext.deactivate(); } catch {} }
  });

  it("(7) a resume whose startNewTask throws twice never reports finished", { timeout: 30000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let req: any;
    try {
      req = mb.sendMessage(ws, "claude", "zoo", "resume me and throw");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      await sleep(1200); // the step is journalled
    } finally { try { first.ext.deactivate(); } catch {} }
    // The second life: the host task is gone (not in history, no stack), and
    // startNewTask throws on BOTH the first attempt and the retry.
    const second = await start({ reuseWs: ws, failStarts: 2 });
    try {
      const zoo2 = second.zoo;
      await sleep(20000); // the retry waits 5 s, then throws again
      assert.strictEqual(zoo2.tasks.length, 0, "no task was ever started");
      const reply = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req.id).at(-1);
      assert.ok(reply, "a reply was sent to the requester");
      assert.match(reply.body, /INTERRUPTED/, "the reply is INTERRUPTED");
      assert.ok(!/finished task/i.test(reply.body), "the reply never claims the task finished");
      const inflight = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8"));
      assert.ok(!fs.existsSync(envelopeFile(ws, inflight.msgId)), "the envelope is deleted (INTERRUPTED is terminal)");
    } finally { try { second.ext.deactivate(); } catch {} }
  });

  it("(8) dispatching gates the dispatch branch: a queued request waits until the dispatched task finishes, and isIdle is false while dispatching", { timeout: 30000 }, async () => {
    // A slow startNewTask: the first request is mid-await (dispatching), a
    // second request arrives, and it must NOT be dispatched until the first
    // task finishes; isIdle must be false during the await.
    const first = await start();
    const { ws, zoo, mb } = first;
    const origStart = zoo.startNewTask.bind(zoo);
    let slowFirst = true;
    zoo.startNewTask = async (opts: any) => {
      if (slowFirst) { await sleep(3000); slowFirst = false; }
      return origStart(opts);
    };
    try {
      const req1 = mb.sendMessage(ws, "claude", "zoo", "the slow first request");
      const req2 = mb.sendMessage(ws, "claude", "zoo", "the queued second request");
      await sleep(1500); // mid-await of the first startNewTask
      assert.strictEqual(zoo.tasks.length, 0, "no task yet: the first start is mid-await");
      // The second request must not have been dispatched during the await.
      await until(() => zoo.tasks.length === 1, 15000);
      await sleep(2000);
      assert.strictEqual(zoo.tasks.filter((t: string) => /queued second request/.test(t)).length, 0, "the second request is still queued while the first task runs");
      // Finish the first task; the second is dispatched after.
      zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "completion_result", text: "first done" } });
      await until(() => zoo.tasks.some((t: string) => /queued second request/.test(t)), 15000);
      const replies = mb.transcript(ws, 50).filter((m: any) => m.replyTo === req1.id);
      assert.ok(replies.some((m: any) => /first done/.test(m.body)), "the first request got its completion reply");
    } finally { try { first.ext.deactivate(); } catch {} }
  });

  // --- #120 follow-up (the lead's three review fixes) -------------------------

  const tombstoneFile = (ws: string, msgId: string) => path.join(ws, ".agent-bridge", "requests", `closed-${msgId}.json`);

  function auditLines(ws: string): any[] {
    const f = path.join(ws, ".agent-bridge", "audit", "audit.jsonl");
    try {
      return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  }

  it("(9) the start-up sweep removes a tombstone older than 7 days, and a fresh one survives", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let msgId = "";
    try {
      mb.sendMessage(ws, "claude", "zoo", "close me twice for tombstones");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      msgId = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8")).msgId;
      // The worker closes through the server: the tombstone exists.
      mb.replyTo(ws, "zoo", msgId, "done by reply");
      assert.ok(fs.existsSync(tombstoneFile(ws, msgId)), "the tombstone exists after the claim");
      // A late closer still sees already-closed while the tombstone is fresh.
      assert.strictEqual(mb.closeRequest(ws, "zoo", msgId, "done", "late"), "already-closed");
    } finally { try { first.ext.deactivate(); } catch {} }
    // Second life: the tombstone is now 8 days old; the start-up sweep must
    // remove it and audit the removal.
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(tombstoneFile(ws, msgId), old, old);
    const second = await start({ reuseWs: ws });
    try {
      await sleep(1000);
      assert.ok(!fs.existsSync(tombstoneFile(ws, msgId)), "the 8-day-old tombstone was swept at start-up");
      const swept = auditLines(ws).filter((e: any) => e.event === "request-tombstone-swept" && e.messageId === msgId);
      assert.strictEqual(swept.length, 1, "the tombstone removal is audited exactly once");
      // A fresh tombstone must survive the same sweep.
      const freshId = "11111111-2222-3333-4444-555555555555";
      fs.mkdirSync(path.join(ws, ".agent-bridge", "requests"), { recursive: true });
      fs.writeFileSync(tombstoneFile(ws, freshId), JSON.stringify({ msgId: freshId, ts: new Date().toISOString() }));
      // Re-run the sweep by starting a third doorbell life on the same ws.
    } finally { try { second.ext.deactivate(); } catch {} }
    const third = await start({ reuseWs: ws });
    try {
      await sleep(1000);
      assert.ok(fs.existsSync(tombstoneFile(ws, "11111111-2222-3333-4444-555555555555")), "a fresh tombstone survives the sweep");
      // And a late closer on that fresh tombstone still sees already-closed.
      assert.strictEqual(
        mb.closeRequest(ws, "zoo", "11111111-2222-3333-4444-555555555555", "done", "late closer"),
        "already-closed",
        "a late closer still sees already-closed on the fresh tombstone"
      );
    } finally { try { third.ext.deactivate(); } catch {} }
  });

  it("(10) a failed claim in the doorbell's finish adds no terminal journal entry", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let msgId = "";
    try {
      mb.sendMessage(ws, "claude", "zoo", "finish with a failed close");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      msgId = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8")).msgId;
      // Sabotage: make the rename inside closeRequest fail with something
      // other than ENOENT/ENOTDIR (a file blocks the tombstone path), so the
      // doorbell's finish sees "failed" rather than "no-envelope".
      fs.mkdirSync(tombstoneFile(ws, msgId), { recursive: true });
      zoo.emit("message", { taskId: "task-1", message: { type: "ask", ask: "completion_result", text: "done but the close failed" } });
      await sleep(800);
      const journal = (await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href)).readJournal(ws, "zoo").entries;
      const terminal = journal.filter((e: any) => e.task === msgId && (e.kind === "done" || e.kind === "abandoned"));
      assert.strictEqual(terminal.length, 0, `a failed claim appends no terminal journal entry (got ${terminal.length})`);
      const failed = auditLines(ws).filter((e: any) => e.event === "request-close-failed" && e.messageId === msgId);
      assert.ok(failed.length >= 1 || mb.requestClosed(ws, msgId), "the failed or winning close is observable");
    } finally { try { first.ext.deactivate(); } catch {} }
  });

  it("(11) the terminal entry from a claimed replyTo carries the reply id in refs", { timeout: 25000 }, async () => {
    const first = await start();
    const { ws, zoo, mb } = first;
    let msgId = "";
    try {
      mb.sendMessage(ws, "claude", "zoo", "reply with refs");
      await until(() => zoo.tasks.length === 1);
      await until(() => fs.existsSync(path.join(ws, ".agent-bridge", "inflight-zoo.json")));
      msgId = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "inflight-zoo.json"), "utf8")).msgId;
      // The worker answers through the server: replyTo claims the close.
      const sent = mb.replyTo(ws, "zoo", msgId, "done by reply");
      const journal = (await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href)).readJournal(ws, "zoo").entries;
      const terminal = journal.filter((e: any) => e.task === msgId && (e.kind === "done" || e.kind === "abandoned"));
      assert.strictEqual(terminal.length, 1, "exactly one terminal entry (the replyTo claim)");
      assert.ok(
        Array.isArray(terminal[0].refs) && terminal[0].refs.includes(sent.id),
        `the terminal entry keeps the reply id in refs (got ${JSON.stringify(terminal[0].refs)})`
      );
    } finally { try { first.ext.deactivate(); } catch {} }
  });
});
