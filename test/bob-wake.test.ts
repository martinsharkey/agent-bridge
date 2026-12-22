// bob-api doorbell (extension/bob-wake.js): idle detection from the host's
// own log, log selection by extension-host pid, and delivery as a new task.
// v0.6.6 (PR #68 review): the current-chat path and its OS Return press are
// removed — the press could land on an approval button, and nothing the
// bridge does may press approve or reject. Every dependency is injected, so
// no editor runs.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bw = require(path.join(root, "extension", "bob-wake.js"));

// Scratch files under the repo's gitignored tmp/ (v0.6.6 brief).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const line = (ts: string, msg: string, module = "ChatManager") => JSON.stringify({ ts, level: "debug", module, msg });

const WAKE = { delivery: "new-task", fallback: "new-task", mode: "agent", focusCommand: "x.focus", logsDir: ".x/logs", pollMs: 10, quietMs: 1000, userIdleMs: 5000, confirmMs: 3000, requestBackoffMs: 1000, maxAttempts: 2, focusSettleMs: 0 };

function fakeMailbox(messages: any[]) {
  const acked = new Set<string>();
  return {
    acked,
    readInbox(_ws: string, seat: string, opts: any = {}) {
      const unread = messages.filter((m) => (m.to === seat || m.to === "*") && m.from !== seat && !acked.has(m.id) && (!opts.filter || opts.filter(m)));
      if (opts.ack) for (const m of unread) acked.add(m.id);
      return unread;
    },
  };
}

function harness(over: any = {}) {
  const calls: string[] = [];
  let t = 100_000;
  const state = { state: "idle", lastLineAt: 0, ...over.agent };
  const api = {
    setChatContent: (text: string, append: boolean) => calls.push(`set:${append}:${text.split("\n")[0]}`),
    startTask: async (a: any) => { calls.push(`task:${a.mode}:${a.content.split("\n")[0]}`); },
  };
  const mb = fakeMailbox(over.messages ?? [{ id: "m1", from: "claude", to: "bob", body: "do the thing" }]);
  const bell = bw.makeBobDoorbell({
    api, ws: "/ws", seat: "bob", mb, log: (s: string) => calls.push(`log:${s}`),
    wake: { ...WAKE, ...over.wake },
    now: () => t,
    youAre: () => "You are bob.", instructions: () => "Act only as bob.",
    readAgentState: () => state,
    focus: async () => calls.push("focus"),
    userIdleMs: async () => over.userIdle ?? 60_000,
    notify: (s: string) => calls.push(`notify:${s}`),
  });
  return { bell, calls, mb, state, advance: (ms: number) => (t += ms), snapshot: () => bell.snapshot() };
}

describe("bob-wake: host log", () => {
  it("busy after a loop start, idle after its completion, unknown without a recognized loop event", () => {
    assert.strictEqual(bw.agentStateFromLog(line("2026-10-29T10:00:00Z", bw.LOOP_START)).state, "busy");
    assert.strictEqual(bw.agentStateFromLog([line("2026-10-29T10:00:00Z", bw.LOOP_START), line("2026-10-29T10:00:05Z", bw.LOOP_DONE)].join("\n")).state, "idle");
    assert.strictEqual(bw.agentStateFromLog(line("2026-10-29T10:00:00Z", "Session connected", "MCP")).state, "unknown");
    assert.strictEqual(bw.agentStateFromLog("not json\n").state, "unknown");
  });

  it("ignores loop messages from other modules and keeps the last line time", () => {
    const s = bw.agentStateFromLog([line("2026-10-29T10:00:00Z", bw.LOOP_START, "Other"), line("2026-10-29T10:00:09Z", "x", "MCP")].join("\n"));
    assert.strictEqual(s.state, "unknown");
    assert.strictEqual(s.lastLineAt, Date.parse("2026-10-29T10:00:09Z"));
  });

  it("finds the newest log of this extension-host pid only", () => {
    const dir = scratch("bobwake");
    fs.mkdirSync(path.join(dir, "ws-a")); fs.mkdirSync(path.join(dir, "ws-b"));
    fs.writeFileSync(path.join(dir, "ws-a", "bob-ws-a-p42-1.log"), "a");
    fs.writeFileSync(path.join(dir, "ws-b", "bob-ws-b-p7-1.log"), "b");
    assert.strictEqual(bw.findHostLog(dir, 42), path.join(dir, "ws-a", "bob-ws-a-p42-1.log"));
    assert.strictEqual(bw.findHostLog(dir, 999), null);
  });
});

describe("bob-wake: delivery", () => {
  it("delivers as a new task, never touching the chat input or pressing a key", async () => {
    const h = harness();
    await h.bell.tick();
    assert.deepStrictEqual(h.calls.filter((c) => !c.startsWith("log:")), ["task:agent:Bridge message from claude (id m1)."]);
    assert.ok(h.mb.acked.has("m1"));
  });

  it("never delivers while the agent is busy", async () => {
    const h = harness({ agent: { state: "busy" } });
    await h.bell.tick();
    assert.deepStrictEqual(h.calls, []);
    assert.strictEqual(h.mb.acked.size, 0);
  });

  it("waits for the quiet period after the last log line", async () => {
    const h = harness({ agent: { state: "idle", lastLineAt: 99_500 } });
    await h.bell.tick();
    assert.deepStrictEqual(h.calls, []);
  });

  it("unknown state never starts a new task or listener", async () => {
    const h = harness({ agent: { state: "unknown", lastLineAt: 0 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 0);
  });

  it("a delivery retry is independently backed off and capped by message id", async () => {
    const h = harness();
    await h.bell.tick();
    h.advance(4000);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 1);
    h.advance(999);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 1, "no retry before configured backoff");
    h.advance(1);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 1, "retry does not ring before a fresh idle completion event");
    h.advance(4000);
    await h.bell.tick();
    h.advance(1000);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 1, "an unconfirmed retry leaves the seat blocked until host state is observed");
    assert.deepStrictEqual(h.snapshot().waitingRequestIds, []);
  });

  it("a broadcast is noted, never delivered", async () => {
    const h = harness({ messages: [{ id: "b1", from: "zoo", to: "*", body: "fyi" }] });
    await h.bell.tick();
    assert.ok(!h.calls.some((c) => c.startsWith("task:")));
    assert.ok(h.mb.acked.has("b1"));
  });

  it("the chat input is never touched in any delivery mode", async () => {
    const h = harness({ wake: { delivery: "new-task" } });
    await h.bell.tick();
    assert.ok(!h.calls.some((c) => c.startsWith("set:")), "the chat input was touched");
  });
});

describe("bob-wake: OS permission monitor", () => {
  function monitor(results: boolean[]) {
    const ev: string[] = [];
    let i = 0;
    const m = bw.makePermissionMonitor({
      log: () => {},
      check: async () => results[Math.min(i++, results.length - 1)],
      request: async () => ev.push("request"),
      record: (s: string) => ev.push(`record:${s}`),
      lost: () => ev.push("lost"),
      restored: () => ev.push("restored"),
    });
    return { m, ev };
  }

  it("granted at start: records confirmed once, asks nobody", async () => {
    const { m, ev } = monitor([true, true]);
    assert.strictEqual(await m.verify(), true);
    await m.verify();
    assert.deepStrictEqual(ev, ["record:confirmed"]);
  });

  it("missing: records FAILED, opens the prompt and tells the owner once per loss", async () => {
    const { m, ev } = monitor([false, false]);
    assert.strictEqual(await m.verify(), false);
    await m.verify();
    assert.deepStrictEqual(ev, ["record:FAILED: Accessibility permission off", "request", "lost"]);
  });

  it("revoked later, then restored: both transitions are reported", async () => {
    const { m, ev } = monitor([true, false, true]);
    await m.verify(); await m.verify(); await m.verify();
    assert.deepStrictEqual(ev, ["record:confirmed", "record:FAILED: Accessibility permission off", "request", "lost", "record:confirmed", "restored"]);
  });

  it("a check that throws counts as not granted", async () => {
    const ev: string[] = [];
    const m = bw.makePermissionMonitor({ log: () => {}, check: async () => { throw new Error("no osascript"); }, request: async () => {}, record: (s: string) => ev.push(s), lost: () => {}, restored: () => {} });
    assert.strictEqual(await m.verify(), false);
    assert.ok(ev[0].startsWith("FAILED"));
  });
});

describe("mailbox: seat wake status (#52)", () => {
  it("recordWake is shown by listAgents and audited only on change", async () => {
    const mb = await import("../server/src/mailbox.js");
    const ws = scratch("bobwake-ws");
    (await import("../server/src/workspace.js")).writeInitMarker(ws, { hosts: [], via: "init" });
    mb.heartbeat(ws, "bob");
    assert.strictEqual(mb.listAgents(ws).find((a: any) => a.name === "bob")?.wake, undefined);
    assert.strictEqual(mb.recordWake(ws, "bob", { level: "new-task", status: "FAILED: Accessibility permission off" }), undefined);
    const seat = mb.listAgents(ws).find((a: any) => a.name === "bob");
    assert.strictEqual(seat?.wake?.status, "FAILED: Accessibility permission off");
    mb.recordWake(ws, "bob", { level: "new-task", status: "FAILED: Accessibility permission off" });
    mb.recordWake(ws, "bob", { level: "new-task", status: "confirmed" });
    const audit = fs.readFileSync(mb.auditFile(ws), "utf8").split("\n").filter((l) => l.includes('"seat-wake"'));
    assert.strictEqual(audit.length, 2);
  });
});
