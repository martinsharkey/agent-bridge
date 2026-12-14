// Mesh sub-task 8 (plan: mesh-plan.md): how a local tool reaches a peer. A tool leaves
// a request file; the gateway's broker runs it over the peer link and answers. Also
// presence: a peer's live seats appear here as proxy seats.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeServers, linkPair, node, pairDirectly, waitFor } from "./helpers/mesh.js";
import { Mirror } from "../server/src/mesh/mirror.js";
import { Broker } from "../server/src/mesh/broker.js";
import { Presence } from "../server/src/mesh/presence.js";
import { RpcServer, makeAllow } from "../server/src/mesh/rpc.js";
import { gatewayFile, meshCall, meshRoute, rpcDir, gatewayRunning } from "../server/src/mesh/client.js";
import { MeshError, type Link } from "../server/src/mesh/protocol.js";
import { loadConfig, writePrivate } from "../server/src/mesh/config.js";
import { heartbeat, listAgents } from "../server/src/mailbox.js";

const brokers: Broker[] = [];
after(() => {
  for (const b of brokers) b.stop();
  closeServers();
});

function gatewayUp(ws: string, alias: string): void {
  writePrivate(gatewayFile(ws), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), at: new Date().toISOString(), alias, links: {}, pending: {} }));
}

/** alpha asks, beta answers; `caps` is what alpha may ask beta. */
async function rig(caps: string[] = ["*"], policy?: object) {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b, caps, ["*"]);
  if (policy) fs.writeFileSync(path.join(b.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const mirror = new Mirror({ ws: b.ws, getConfig: () => loadConfig(b.ws), getLink: () => undefined, log: () => {} });
  const rpc = new RpcServer({ ws: b.ws, getConfig: () => loadConfig(b.ws), mirror, log: () => {} });
  const peer = () => loadConfig(b.ws)!.peers.find((p) => p.alias === "alpha");
  const [la] = await linkPair(a, b, {}, { allow: makeAllow(peer), handle: rpc.handlerFor("alpha") });
  const holder: { link?: Link } = { link: la };
  const broker = new Broker({ ws: a.ws, getLink: (alias) => (alias === "beta" ? holder.link : undefined), log: () => {}, pollMs: 20 });
  brokers.push(broker);
  broker.start();
  gatewayUp(a.ws, "alpha");
  return { a, b, la, holder, broker };
}

describe("mesh client and broker", () => {
  it("a tool's request is run over the peer link and answered", async () => {
    const r = await rig();
    heartbeat(r.b.ws, "bob");
    const res = (await meshCall(r.a.ws, "beta", "list_agents", {})) as { agents: Array<{ name: string }> };
    assert.ok(res.agents.some((x) => x.name === "beta-bob"));
    assert.deepStrictEqual(fs.readdirSync(rpcDir(r.a.ws)), [], "request and answer files are cleaned up");
  });

  it("the peer's refusal reaches the tool with its code", async () => {
    const r = await rig(["list_agents"]);
    await assert.rejects(() => meshCall(r.a.ws, "beta", "interrupt", { as: "zoo", seat: "bob" }), (e: unknown) => e instanceof MeshError && e.code === "forbidden");
  });

  it("the peer's authority refusal reaches the tool as a reason", async () => {
    const r = await rig(["*"], { lead: "claude" });
    await assert.rejects(() => meshCall(r.a.ws, "beta", "interrupt", { as: "zoo", seat: "bob" }), /only the policy lead/);
  });

  it("says so when the gateway is not running", async () => {
    const r = await rig();
    fs.unlinkSync(gatewayFile(r.a.ws));
    await assert.rejects(() => meshCall(r.a.ws, "beta", "list_agents", {}), /gateway is not running/);
    assert.strictEqual(gatewayRunning(r.a.ws), null);
  });

  it("says so when the peer is not connected, and for an alias that was never paired", async () => {
    const r = await rig();
    r.holder.link = undefined;
    await assert.rejects(() => meshCall(r.a.ws, "beta", "list_agents", {}), /not connected/);
    await assert.rejects(() => meshCall(r.a.ws, "nobody", "list_agents", {}), /no paired peer "nobody"/);
  });

  it("does not broker `message` or an unknown op: messages go only through the mirror", async () => {
    const r = await rig();
    await assert.rejects(() => meshCall(r.a.ws, "beta", "message", { id: "x".repeat(8), from: "zoo", to: "bob", body: "hi" }), (e: unknown) => e instanceof MeshError && e.code === "bad_request");
    await assert.rejects(() => meshCall(r.a.ws, "beta", "shell", {}), (e: unknown) => e instanceof MeshError && e.code === "bad_request");
  });

  it("a stale gateway heartbeat counts as not running", async () => {
    const r = await rig();
    assert.ok(gatewayRunning(r.a.ws));
    assert.strictEqual(gatewayRunning(r.a.ws, Date.now() + 60_000), null);
  });

  it("routes only names that stand for a peer's seats, and only when the mesh is on", async () => {
    const r = await rig();
    assert.deepStrictEqual(meshRoute(r.a.ws, "beta-bob"), { alias: "beta", seat: "bob" });
    assert.strictEqual(meshRoute(r.a.ws, "bob"), null);
    assert.strictEqual(meshRoute(r.a.ws, "human"), null);
    const plain = node("gamma");
    assert.strictEqual(meshRoute(plain.ws, "beta-bob"), null, "a workspace with no peers routes nothing");
  });
});

describe("mesh presence", () => {
  it("shows the peer's live seats as proxy seats", async () => {
    const r = await rig();
    heartbeat(r.b.ws, "bob", { product: "Zoo Code", llm: "some-model" });
    const presence = new Presence({ ws: r.a.ws, getConfig: () => loadConfig(r.a.ws), getLink: () => r.holder.link, log: () => {} });
    await presence.poll();
    const seat = await waitFor(() => listAgents(r.a.ws).find((x) => x.name === "beta-bob"), 3000, "proxy seat");
    assert.strictEqual(seat.product, "Zoo Code");
    assert.strictEqual(seat.host, "mesh:beta");
    assert.strictEqual(seat.llm, "some-model");
    assert.strictEqual(seat.alive, true);
    assert.ok(!listAgents(r.a.ws).some((x) => x.name === "beta-human" || x.name === "beta-agent-bridge"));
  });

  it("is quiet when the peer has not granted list_agents", async () => {
    const r = await rig(["message"]);
    heartbeat(r.b.ws, "bob");
    const presence = new Presence({ ws: r.a.ws, getConfig: () => loadConfig(r.a.ws), getLink: () => r.holder.link, log: () => {} });
    await presence.poll();
    assert.ok(!listAgents(r.a.ws).some((x) => x.name === "beta-bob"));
  });
});
