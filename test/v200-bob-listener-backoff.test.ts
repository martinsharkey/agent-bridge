// Issue #200: the Bob doorbell's listener delivery starts a new listener task
// whenever the agent is idle while requests wait, with no backoff and no cap.
// This file pins the fix: per-request exponential backoff
// (requestBackoffMs, 2x, 4x ...) and a hard cap of maxAttempts listener
// starts per waiting request, with a log line when the cap is reached.
// Every dependency is injected, so no editor runs.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bw = require(path.join(root, "extension", "bob-wake.js"));

const WAKE = {
  delivery: "listener", fallback: "new-task", mode: "agent", focusCommand: "x.focus",
  logsDir: ".x/logs", pollMs: 10, quietMs: 0, confirmMs: 0,
  requestBackoffMs: 20_000, maxAttempts: 3, focusSettleMs: 0,
  listenerMode: "agent-bridge", listenerPrompt: "Start listening on agent-bridge.",
};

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
    startTask: async (a: any) => { calls.push(`task:${a.mode}:${String(a.content).split("\n")[0]}`); },
  };
  const mb = fakeMailbox(over.messages ?? [{ id: "m1", from: "claude", to: "bob", body: "do the thing" }]);
  const bell = bw.makeBobDoorbell({
    api, ws: "/ws", seat: "bob", mb, log: (s: string) => calls.push(`log:${s}`),
    wake: { ...WAKE, ...over.wake },
    now: () => t,
    youAre: () => "You are bob.", instructions: () => "Act only as bob.",
    readAgentState: () => state,
    workspaceFolder: "/ws",
    notify: (s: string) => calls.push(`notify:${s}`),
  });
  const tasks = () => calls.filter((c) => c.startsWith("task:"));
  const logs = () => calls.filter((c) => c.startsWith("log:"));
  return { bell, calls, mb, state, tasks, logs, advance: (ms: number) => (t += ms), snapshot: () => bell.snapshot() };
}

describe("bob listener doorbell backoff (#200)", () => {
  it("backs off exponentially per waiting request: 20s, 40s, 80s", async () => {
    const h = harness();
    await h.bell.tick(); // attempt 1 starts the listener immediately
    assert.strictEqual(h.tasks().length, 1);
    h.advance(19_999);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 1, "no second listener before 20s backoff");
    h.advance(1);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 2, "second listener after 20s");
    h.advance(39_999);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 2, "no third listener before 40s backoff");
    h.advance(1);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 3, "third listener after 40s");
    const snap = h.snapshot();
    assert.strictEqual(snap.requests.m1.attempts, 3);
  });

  it("stops at maxAttempts listener starts per request and logs the cap", async () => {
    const h = harness();
    await h.bell.tick();          // attempt 1
    h.advance(20_000);
    await h.bell.tick();          // attempt 2
    h.advance(40_000);
    await h.bell.tick();          // attempt 3 — the cap
    assert.strictEqual(h.tasks().length, 3);
    h.advance(80_000);
    await h.bell.tick();
    h.advance(160_000);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 3, "no further listener starts after the cap");
    assert.ok(h.logs().some((l) => l.includes("m1") && l.includes("cap")), "cap is logged");
    const snap = h.snapshot();
    assert.strictEqual(snap.requests.m1.attempts, 3);
    assert.strictEqual(snap.requests.m1.status, "capped");
  });

  it("the cap is per request: each waiting request is tracked and capped on its own", async () => {
    const h = harness({ messages: [
      { id: "m1", from: "claude", to: "bob", body: "first" },
      { id: "m2", from: "zoo", to: "bob", body: "second" },
    ] });
    for (let i = 0; i < 3; i++) { await h.bell.tick(); h.advance(100_000); }
    // One listener start per tick serves every ringable waiting request.
    assert.strictEqual(h.tasks().length, 3);
    assert.strictEqual(h.snapshot().requests.m1.attempts, 3, "m1 capped on its own record");
    assert.strictEqual(h.snapshot().requests.m2.attempts, 3, "m2 capped on its own record");
    h.advance(100_000);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 3, "both capped: no more listener starts");
  });

  it("a request that is answered resets: no listener starts when nothing waits", async () => {
    const h = harness();
    await h.bell.tick();
    h.mb.acked.add("m1"); // the request is answered/gone
    h.advance(100_000);
    await h.bell.tick();
    assert.strictEqual(h.tasks().length, 1, "no listener start when nothing waits");
    assert.strictEqual(h.snapshot().requests.m1, undefined, "the answered request's record is dropped");
  });
});
