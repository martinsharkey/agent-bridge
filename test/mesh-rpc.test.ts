// Mesh sub-task 8 (plan: mesh-plan.md): every operation a paired peer may ask, run
// through the receiving workspace's own mailbox functions. The caller's seat is the
// local proxy seat `<alias>-<seat>`, so the workspace's existing authority rules
// decide, and a peer can not be `human` or a local seat.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeServers, linkPair, node, pairDirectly } from "./helpers/mesh.js";
import { Mirror } from "../server/src/mesh/mirror.js";
import { MeshError } from "../server/src/mesh/protocol.js";
import { RpcServer, makeAllow, scrubPaths } from "../server/src/mesh/rpc.js";
import { loadConfig, saveConfig } from "../server/src/mesh/config.js";
import { allMessages, heartbeat, readInbox, sendMessage, queuedFor } from "../server/src/mailbox.js";

after(closeServers);

/** alpha is the caller, beta the receiver. `caps` is what alpha may ask beta. */
async function rig(caps: string[] = ["*"], policy?: object) {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b, caps, ["*"]);
  if (policy) fs.writeFileSync(path.join(b.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const mirror = new Mirror({ ws: b.ws, getConfig: () => loadConfig(b.ws), getLink: () => undefined, log: () => {} });
  const rpc = new RpcServer({ ws: b.ws, getConfig: () => loadConfig(b.ws), mirror, log: () => {} });
  const peer = () => loadConfig(b.ws)!.peers.find((p) => p.alias === "alpha");
  const [la] = await linkPair(a, b, {}, { allow: makeAllow(peer), handle: rpc.handlerFor("alpha") });
  const call = (op: string, args: unknown) => la.call(op, args);
  return { a, b, la, call };
}

const code = (c: string) => (e: unknown) => e instanceof MeshError && e.code === c;
const failed = (re: RegExp) => (e: unknown) => e instanceof MeshError && e.code === "failed" && re.test(e.message);

/** A message from alpha's seat `zoo` waiting in beta's queue for `bob`. */
async function deliver(r: Awaited<ReturnType<typeof rig>>, body = "do the thing") {
  const id = crypto.randomUUID();
  await r.call("message", { id, from: "zoo", to: "bob", body });
  return id;
}

describe("mesh rpc: ops and their authority", () => {
  it("message: delivers from the caller's proxy seat", async () => {
    const r = await rig();
    const id = await deliver(r);
    const got = readInbox(r.b.ws, "bob")[0];
    assert.strictEqual(got.id, id);
    assert.strictEqual(got.from, "alpha-zoo");
  });

  it("list_agents: names are in the caller's namespace, proxies, human and the bridge are left out, no path leaves", async () => {
    const r = await rig();
    heartbeat(r.b.ws, "bob", { host: "test-host", product: "Zoo Code" });
    await deliver(r); // creates the proxy seat alpha-zoo here
    const res = (await r.call("list_agents", {})) as { alias: string; agents: Array<Record<string, unknown>> };
    assert.strictEqual(res.alias, "beta");
    const names = res.agents.map((a) => a.name);
    assert.ok(names.includes("beta-bob"), JSON.stringify(names));
    assert.ok(!names.some((n) => /alpha-zoo|human|agent-bridge/.test(String(n))), JSON.stringify(names));
    assert.ok(!JSON.stringify(res).includes(r.b.ws), "no workspace path in the result");
    assert.strictEqual(res.agents.find((a) => a.name === "beta-bob")!.product, "Zoo Code");
  });

  it("status: no workspace path, seats prefixed, the lead named as the caller sees it", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    heartbeat(r.b.ws, "bob");
    const s = (await r.call("status", {})) as { alias: string; seats: Array<{ name: string }>; policy: { lead?: string } };
    assert.ok(!JSON.stringify(s).includes(r.b.ws));
    assert.strictEqual(s.alias, "beta");
    assert.ok(s.seats.some((x) => x.name === "beta-bob"));
    assert.strictEqual(s.policy.lead, "zoo", "a proxy of the caller is shown as the caller's own seat");
  });

  it("transcript: only what was exchanged with the caller, names in the caller's namespace", async () => {
    const r = await rig();
    sendMessage(r.b.ws, "bob", "carl", "a private local exchange");
    await deliver(r, "hello bob");
    sendMessage(r.b.ws, "bob", "alpha-zoo", "hello zoo");
    const res = (await r.call("transcript", { limit: 50 })) as { messages: Array<{ from: string; to: string; body: string }> };
    const bodies = res.messages.map((m) => m.body);
    assert.deepStrictEqual(bodies, ["hello bob", "hello zoo"]);
    assert.deepStrictEqual([res.messages[0].from, res.messages[0].to], ["zoo", "beta-bob"]);
    assert.deepStrictEqual([res.messages[1].from, res.messages[1].to], ["beta-bob", "zoo"]);
    await assert.rejects(() => r.call("transcript", { limit: 0 }), code("bad_request"));
    await assert.rejects(() => r.call("transcript", { limit: 201 }), code("bad_request"));
  });

  it("cancel: the caller cancels its own request, and nobody else's", async () => {
    const r = await rig();
    const id = await deliver(r);
    const other = sendMessage(r.b.ws, "carl", "bob", "carl's request");
    await assert.rejects(() => r.call("cancel", { as: "zoo", id: other.id }), failed(/only the request's issuer/));
    const out = (await r.call("cancel", { as: "zoo", id })) as { cancelled: boolean };
    assert.strictEqual(out.cancelled, true);
    assert.ok(allMessages(r.b.ws).find((m) => m.id === id)!.cancelled);
    const again = (await r.call("cancel", { as: "zoo", id })) as { cancelled: boolean; already?: boolean };
    assert.deepStrictEqual(again, { cancelled: false, already: true });
  });

  it("queue, queue_reorder, queue_drop: allowed to the policy lead, listed in the caller's namespace", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    const first = sendMessage(r.b.ws, "carl", "bob", "first").id;
    const second = sendMessage(r.b.ws, "carl", "bob", "second").id;
    const q = (await r.call("queue", { as: "zoo", seat: "bob" })) as { queue: Array<{ id: string; from: string; to: string }> };
    assert.deepStrictEqual(q.queue.map((x) => x.id), [first, second]);
    assert.strictEqual(q.queue[0].to, "beta-bob");
    const re = (await r.call("queue_reorder", { as: "zoo", seat: "bob", id: second })) as { queue: string[] };
    assert.deepStrictEqual(re.queue, [second, first]);
    const dr = (await r.call("queue_drop", { as: "zoo", seat: "bob", id: first, reason: "not needed" })) as { dropped: boolean };
    assert.strictEqual(dr.dropped, true);
    assert.deepStrictEqual(queuedFor(r.b.ws, "bob").map((m) => m.id), [second]);
  });

  it("interrupt, reload and update_check: allowed to the lead, with no path in the result", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    const i = (await r.call("interrupt", { as: "zoo", seat: "bob", reason: "stop", instruction: "do this instead" })) as { applied: boolean; queued: number };
    assert.strictEqual(i.applied, true);
    assert.ok(i.queued >= 1);
    assert.deepStrictEqual(await r.call("reload", { as: "zoo", seat: "bob", reason: "new rules" }), { applied: true });
    const u = (await r.call("update_check", { as: "zoo" })) as { requested: boolean };
    assert.strictEqual(u.requested, true);
    assert.ok(!JSON.stringify([i, u]).includes(r.b.ws));
  });

  it("decide: authority is the issuer, the lead or human; with no pending approval nothing is pressed", async () => {
    const r = await rig(["*"], { lead: "claude" });
    const id = await deliver(r);
    const hash = "a".repeat(64);
    const res = (await r.call("decide", { as: "zoo", id, decision: "approve", hash })) as { applied: boolean; result: string };
    assert.strictEqual(res.applied, false);
    assert.match(res.result, /NOT APPLIED/);
    const carl = sendMessage(r.b.ws, "carl", "bob", "carl's");
    await assert.rejects(() => r.call("decide", { as: "zoo", id: carl.id, decision: "approve", hash }), failed(/only the request's issuer/));
    await assert.rejects(() => r.call("decide", { as: "zoo", id, decision: "approve", hash: "short" }), code("bad_request"));
  });
});

describe("mesh rpc: what a peer can not do", () => {
  it("a caller who is not the lead can not interrupt, reload, drop or update", async () => {
    const r = await rig(["*"], { lead: "claude" });
    await assert.rejects(() => r.call("interrupt", { as: "zoo", seat: "bob" }), failed(/only the policy lead/));
    await assert.rejects(() => r.call("reload", { as: "zoo", seat: "bob" }), failed(/only the policy lead/));
    await assert.rejects(() => r.call("update_check", { as: "zoo" }), failed(/only the policy lead/));
    await assert.rejects(() => r.call("queue", { as: "zoo", seat: "bob" }), failed(/can list/));
  });

  it("the peer can not be the human seat: `as: human` becomes the proxy seat alpha-human", async () => {
    const r = await rig(["*"], { lead: "claude" });
    await assert.rejects(() => r.call("interrupt", { as: "human", seat: "bob" }), (e: unknown) => e instanceof MeshError && (e.code === "bad_request" || e.code === "failed"));
    assert.ok(!fs.existsSync(path.join(r.b.ws, ".agent-bridge", "interrupt-bob.json")));
  });

  it("a proxy seat, human and the bridge are not valid targets", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    for (const seat of ["alpha-zoo", "human", "agent-bridge"]) {
      await assert.rejects(() => r.call("interrupt", { as: "zoo", seat }), code("bad_request"), seat);
      await assert.rejects(() => r.call("reload", { as: "zoo", seat }), code("bad_request"), seat);
    }
  });

  it("an operation outside the granted capabilities is refused before it runs", async () => {
    const r = await rig(["message", "list_agents"], { lead: "alpha-zoo" });
    await assert.rejects(() => r.call("interrupt", { as: "zoo", seat: "bob" }), code("forbidden"));
    await assert.rejects(() => r.call("status", {}), code("forbidden"));
    assert.ok(Array.isArray(((await r.call("list_agents", {})) as { agents: unknown[] }).agents));
  });

  it("cancel rides on the message capability", async () => {
    const r = await rig(["message"]);
    const id = await deliver(r);
    assert.strictEqual(((await r.call("cancel", { as: "zoo", id })) as { cancelled: boolean }).cancelled, true);
  });

  it("an unknown operation is refused", async () => {
    const r = await rig();
    await assert.rejects(() => r.call("shell", { cmd: "id" }), code("forbidden"));
  });

  it("malformed or extra arguments are rejected without running anything", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    await assert.rejects(() => r.call("interrupt", { as: "zoo", seat: "bob", extra: 1 }), code("bad_request"));
    await assert.rejects(() => r.call("interrupt", { as: "../zoo", seat: "bob" }), code("bad_request"));
    await assert.rejects(() => r.call("reload", { as: "zoo" }), code("bad_request"));
    await assert.rejects(() => r.call("queue_drop", { as: "zoo", seat: "bob", id: "x" }), code("bad_request"));
    await assert.rejects(() => r.call("list_agents", { x: 1 }), code("bad_request"));
    await assert.rejects(() => r.call("message", { id: "short", from: "zoo", to: "bob", body: "x" }), code("bad_request"));
  });

  it("a peer unpaired meanwhile is refused on the next request", async () => {
    const r = await rig();
    const cfg = loadConfig(r.b.ws)!;
    saveConfig(r.b.ws, { ...cfg, peers: [] });
    await assert.rejects(() => r.call("list_agents", {}), code("forbidden"));
  });

  it("error text is scrubbed of filesystem paths and capped", () => {
    const out = scrubPaths(`ENOENT at /work/space/.agent-bridge/x and /home/u/y ${"z".repeat(500)}`, ["/work/space", "/home/u"]);
    assert.ok(!out.includes("/work/space") && !out.includes("/home/u"));
    assert.match(out, /<path>\/\.agent-bridge\/x and <path>\/y/);
    assert.ok(out.length <= 300);
  });
});

