// #201: the doorbell expects Bob to sit in listener mode. When Bob is working
// in Agent mode, a listener task cannot act on the request — it only folds or
// interrupts the work in progress. So (1) the listener is started only when
// the seat is idle and quiet, or when the seat has not shown activity
// recently (never while busy); and (2) a per-seat `doorbell` policy setting
// can turn the ringing off for seats that read their inbox on their own
// schedule. Every dependency is injected, so no editor runs.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bw = require(path.join(root, "extension", "bob-wake.js"));
const policy = await import("../server/src/policy.js");

const line = (ts: string, msg: string, module = "ChatManager") => JSON.stringify({ ts, level: "debug", module, msg });

const WAKE = {
  delivery: "listener", fallback: "new-task", mode: "agent", focusCommand: "x.focus",
  logsDir: ".x/logs", pollMs: 10, quietMs: 1000, userIdleMs: 5000, confirmMs: 3000,
  requestBackoffMs: 1000, maxAttempts: 2, focusSettleMs: 0,
  listenerMode: "agent-bridge", listenerPrompt: "Start listening on agent-bridge.",
  integrationCheckMs: 600000,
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
    setChatContent: (text: string, append: boolean) => calls.push(`set:${append}`),
  };
  const mb = fakeMailbox(over.messages ?? [{ id: "m1", from: "claude", to: "bob", body: "do the thing" }]);
  const bell = bw.makeBobDoorbell({
    api, ws: "/ws", seat: "bob", mb, log: (s: string) => calls.push(`log:${s}`),
    wake: { ...WAKE, ...over.wake },
    doorbell: over.doorbell,
    now: () => t,
    youAre: () => "You are bob.", instructions: () => "Act only as bob.",
    readAgentState: () => state,
    notify: (s: string) => calls.push(`notify:${s}`),
  });
  return { bell, calls, mb, state, advance: (ms: number) => (t += ms), snapshot: () => bell.snapshot() };
}

describe("#201: never ring while busy in Agent mode", () => {
  it("busy: no listener start even with requests waiting", async () => {
    const h = harness({ agent: { state: "busy", lastLineAt: 0 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 0);
    assert.deepStrictEqual(h.snapshot().waitingRequestIds, []);
  });

  it("idle but not yet quiet: no listener start", async () => {
    const h = harness({ agent: { state: "idle", lastLineAt: 99_500 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 0);
  });

  it("idle and quiet with waiting requests: the listener starts once, then backs off (no loop)", async () => {
    const h = harness({ agent: { state: "idle", lastLineAt: 0 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:agent-bridge:")).length, 1, "listener started");
    // The listener confirm window (confirmMs 3000) has not passed: no re-ring.
    h.advance(1000);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:agent-bridge:")).length, 1, "no re-ring inside the confirm window");
    // Unconfirmed after confirmMs: back off (requestBackoffMs 1000), not re-ring.
    h.advance(2000);
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:agent-bridge:")).length, 1, "no re-ring immediately after an unconfirmed listener");
    // After the backoff and a fresh quiet period, it may try again, but capped.
    h.advance(1000);
    await h.bell.tick();
    const rings = h.calls.filter((c) => c.startsWith("task:agent-bridge:")).length;
    assert.ok(rings >= 1 && rings <= 2, `re-ring after backoff is allowed but bounded (${rings})`);
  });

  it("recent activity (log line within quietMs) is treated as busy: no ring", async () => {
    const h = harness({ agent: { state: "idle", lastLineAt: 99_999 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 0);
  });
});

describe("#201: per-seat doorbell policy setting", () => {
  it('doorbell "off": the seat reads its inbox on its own schedule — no task, no listener, no ack', async () => {
    const h = harness({ doorbell: "off", agent: { state: "idle", lastLineAt: 0 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:")).length, 0);
    assert.strictEqual(h.mb.acked.size, 0, "off means the doorbell does not even ack broadcasts");
  });

  it('doorbell unset: today\'s behaviour (listener rings when idle and quiet)', async () => {
    const h = harness({ agent: { state: "idle", lastLineAt: 0 } });
    await h.bell.tick();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("task:agent-bridge:")).length, 1);
  });

  it("policy validation: doorbell must be a seat -> on|off object", () => {
    const ok = policy.validatePolicy({ doorbell: { bob: "off", zoo: "on" } });
    assert.deepStrictEqual((ok as any).doorbell, { bob: "off", zoo: "on" });
    assert.throws(() => policy.validatePolicy({ doorbell: { bob: "sometimes" } }), /doorbell\["bob"\]/);
    assert.throws(() => policy.validatePolicy({ doorbell: { "Bad Seat": "off" } }), /doorbell/);
    assert.throws(() => policy.validatePolicy({ doorbell: "off" }), /doorbell must be an object/);
  });
});
