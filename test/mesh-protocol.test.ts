// Mesh sub-task 5 (plan: mesh-plan.md): the signed request/response protocol.
// Capability gating, sequencing, signature checks, rate and in-flight limits.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import { closeServers, linkPair, node, pairDirectly, sessionPair } from "./helpers/mesh.js";
import { Link, MeshError } from "../server/src/mesh/protocol.js";
import { canonicalJson } from "../server/src/mesh/identity.js";

after(closeServers);

function rig() {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b);
  return { a, b };
}

describe("mesh protocol", () => {
  it("answers a permitted request and returns the handler's result", async () => {
    const { a, b } = rig();
    const [la, lb] = await linkPair(a, b, {}, { handle: async (op, args) => ({ op, echoed: args }) });
    assert.deepStrictEqual(await la.call("status", { x: 1 }), { op: "status", echoed: { x: 1 } });
    assert.deepStrictEqual(await la.call("status", undefined), { op: "status", echoed: null });
    la.close();
    lb.close();
  });

  it("works in both directions at once", async () => {
    const { a, b } = rig();
    const [la, lb] = await linkPair(a, b, { handle: async () => "from-a" }, { handle: async () => "from-b" });
    assert.deepStrictEqual(await Promise.all([la.call("status", null), lb.call("status", null)]), ["from-b", "from-a"]);
    la.close();
  });

  it("refuses an operation the receiver has not granted, without running the handler", async () => {
    const { a, b } = rig();
    let ran = 0;
    const [la] = await linkPair(a, b, {}, { allow: (op) => op === "status", handle: async () => (ran++, "ok") });
    assert.strictEqual(await la.call("status", null), "ok");
    await assert.rejects(() => la.call("interrupt", { seat: "x" }), (e: unknown) => e instanceof MeshError && e.code === "forbidden");
    assert.strictEqual(ran, 1);
    la.close();
  });

  it("applies a capability change on the very next request", async () => {
    const { a, b } = rig();
    let granted = false;
    const [la] = await linkPair(a, b, {}, { allow: () => granted, handle: async () => "ran" });
    await assert.rejects(() => la.call("reload", null), /does not allow/);
    granted = true;
    assert.strictEqual(await la.call("reload", null), "ran");
    la.close();
  });

  it("shows the caller only a generic message when the handler throws something unexpected", async () => {
    const { a, b } = rig();
    const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const [la] = await linkPair(a, b, {}, {
      handle: async (op) => {
        if (op === "status") throw new Error("ENOENT: /Users/secret/path");
        throw new MeshError("bad_request", "seat is required");
      },
      log: (_l, event, fields) => logs.push({ event, fields }),
    });
    await assert.rejects(() => la.call("status", null), (e: unknown) => e instanceof MeshError && e.code === "failed" && !/secret/.test(e.message));
    await assert.rejects(() => la.call("queue", null), /seat is required/);
    assert.ok(logs.some((l) => l.event === "rpc.error" && /secret/.test(String(l.fields?.error))), "the detail is logged locally");
    la.close();
  });

  it("times out a request that is never answered and rejects pending calls on close", async () => {
    const { a, b } = rig();
    const [la, lb] = await linkPair(a, b, {}, { handle: () => new Promise(() => {}) });
    await assert.rejects(() => la.call("status", null, 100), (e: unknown) => e instanceof MeshError && e.code === "timeout");
    const p = la.call("status", null, 5000);
    lb.close();
    await assert.rejects(p, (e: unknown) => e instanceof MeshError && e.code === "closed");
    await assert.rejects(() => la.call("status", null), /closed/);
  });

  it("bounds requests in flight", async () => {
    const { a, b } = rig();
    const release: Array<() => void> = [];
    const [la] = await linkPair(a, b, {}, { maxInFlight: 2, handle: () => new Promise((r) => release.push(() => r("done"))) });
    const first = [la.call("status", null), la.call("status", null)];
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(() => la.call("status", null), (e: unknown) => e instanceof MeshError && e.code === "busy");
    release.forEach((r) => r());
    assert.deepStrictEqual(await Promise.all(first), ["done", "done"]);
    la.close();
  });

  it("rate limits a flood", async () => {
    const { a, b } = rig();
    const [la] = await linkPair(a, b, {}, { ratePerSec: 5, handle: async () => "ok" });
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => la.call("status", null)));
    const busy = results.filter((r) => r.status === "rejected" && (r.reason as MeshError).code === "busy").length;
    assert.ok(busy >= 20, `most of a 40 request burst is refused (${busy})`);
    la.close();
  });

  it("closes the link on a frame whose signature does not verify", async () => {
    const { a, b } = rig();
    const [sa, sb] = await sessionPair(a, b);
    const logs: string[] = [];
    const lb = new Link({ session: sb, identity: b.identity, allow: () => true, handle: async () => "x", log: (_l, e, f) => logs.push(`${e}:${String(f?.why)}`) });
    // a forges a frame by hand, signed with the WRONG identity (b's own, not a's)
    const forged = { t: "req", id: "abc", seq: 1, ts: Date.now(), op: "status", args: null };
    const sig = b.identity.sign("frame", Buffer.from(canonicalJson({ sid: sa.sid, ...forged }), "utf8"));
    sa.conn.send({ ...forged, sig });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(lb.closed);
    assert.ok(logs.some((l) => /signature did not verify/.test(l)));
  });

  it("closes the link on a replayed or out of order frame, a foreign session id, and a malformed frame", async () => {
    for (const mode of ["replay", "other-session", "malformed", "stale"] as const) {
      const { a, b } = rig();
      const [sa, sb] = await sessionPair(a, b);
      const lb = new Link({ session: sb, identity: b.identity, allow: () => true, handle: async () => "x" });
      const sidOf = mode === "other-session" ? "0".repeat(64) : sa.sid;
      const frame = (seq: number, ts = Date.now()) => {
        const body = { t: "req", id: `r${seq}`, seq, ts, op: "status", args: null };
        return { ...body, sig: a.identity.sign("frame", Buffer.from(canonicalJson({ sid: sidOf, ...body }), "utf8")) };
      };
      if (mode === "malformed") sa.conn.send({ t: "req", id: "x" });
      else if (mode === "stale") sa.conn.send(frame(1, Date.now() - 3_600_000));
      else {
        sa.conn.send(frame(1));
        if (mode === "replay") sa.conn.send(frame(1));
      }
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(lb.closed, `${mode}: the link is closed`);
    }
  });

  it("closes the link on a response it never asked for", async () => {
    const { a, b } = rig();
    const [sa, sb] = await sessionPair(a, b);
    const lb = new Link({ session: sb, identity: b.identity, allow: () => true, handle: async () => "x" });
    const body = { t: "res", id: "nope", seq: 1, ts: Date.now(), ok: true, result: 1 };
    sa.conn.send({ ...body, sig: a.identity.sign("frame", Buffer.from(canonicalJson({ sid: sa.sid, ...body }), "utf8")) });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(lb.closed);
  });
});
