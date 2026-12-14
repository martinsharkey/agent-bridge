// Mesh sub-task 9 (plan: mesh-plan.md): the gateway daemon, everything wired. Two
// gateways in one process, over loopback, find each other from a static LAN
// address; WAN is off (its own tests use a local DHT).
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { freePort, node, pairDirectly, waitFor, type Node } from "./helpers/mesh.js";
import { Gateway, logFile } from "../server/src/mesh/gateway.js";
import { gatewayFile, gatewayRunning, meshCall } from "../server/src/mesh/client.js";
import { loadConfig, saveConfig, updateConfig } from "../server/src/mesh/config.js";
import { revokePeer } from "../server/src/mesh/admin.js";
import { heartbeat, listAgents, readInbox, sendMessage } from "../server/src/mailbox.js";

const gateways: Gateway[] = [];
after(async () => {
  await Promise.all(gateways.map((g) => g.stop()));
});

const lo = () => [{ address: "127.0.0.1", cidr: "127.0.0.1/24" }];

async function pair(): Promise<{ a: Node; b: Node; ga: Gateway; gb: Gateway }> {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b);
  const pb = await freePort();
  const pa = await freePort();
  for (const n of [a, b]) updateConfig(n.ws, (c) => ({ ...c, wan: { ...c.wan, enabled: false }, lan: { ...c.lan, port: n === b ? pb : pa } }));
  const cfg = loadConfig(a.ws)!;
  saveConfig(a.ws, { ...cfg, peers: cfg.peers.map((p) => ({ ...p, lan: { host: "127.0.0.1", port: pb } })) });
  const mk = (n: Node) => new Gateway({ ws: n.ws, lan: { addresses: lo, mdns: null, queryIntervalMs: 200 }, presenceMs: 400, beatMs: 300 });
  const ga = mk(a);
  const gb = mk(b);
  gateways.push(ga, gb);
  await Promise.all([ga.start(), gb.start()]);
  await waitFor(() => ga.link("beta") && gb.link("alpha"), 10_000, "both gateways linked");
  return { a, b, ga, gb };
}

describe("mesh gateway", () => {
  it("links two workspaces, carries a message, shows presence and answers a tool's request", async () => {
    const { a, b } = await pair();
    // a message from alpha's seat to a seat of beta
    const sent = sendMessage(a.ws, "zoo", "beta-bob", "hello across the mesh");
    const got = await waitFor(() => readInbox(b.ws, "bob")[0], 8000, "the message at beta");
    assert.strictEqual(got.id, sent.id);
    assert.strictEqual(got.from, "alpha-zoo");
    // presence: beta's live seat appears at alpha as a proxy seat
    heartbeat(b.ws, "bob", { product: "Zoo Code" });
    const seat = await waitFor(() => listAgents(a.ws).find((x) => x.name === "beta-bob"), 8000, "presence of beta-bob");
    assert.strictEqual(seat.alive, true);
    // a tool asks beta something over the broker (default caps allow list_agents)
    const res = (await meshCall(a.ws, "beta", "list_agents", {})) as { agents: Array<{ name: string }> };
    assert.ok(res.agents.some((x) => x.name === "beta-bob"));
    // the heartbeat file says who is linked
    const info = await waitFor(() => { const i = gatewayRunning(a.ws); return i && i.links.beta?.state === "connected" ? i : false; }, 5000, "gateway.json");
    assert.strictEqual(info.alias, "alpha");
    assert.strictEqual(info.links.beta.via, "lan");
  });

  it("a second gateway for the same workspace refuses to start", async () => {
    const { a } = await pair();
    const dup = new Gateway({ ws: a.ws, lan: { addresses: lo, mdns: null } });
    await assert.rejects(() => dup.start(), /already running/);
    assert.ok(gatewayRunning(a.ws), "the first one is untouched");
  });

  it("revoking a peer drops its link within seconds, and the peer can not come back", async () => {
    const { a, b, ga, gb } = await pair();
    revokePeer(b.ws, "alpha");
    await waitFor(() => !gb.link("alpha"), 8000, "beta to drop alpha");
    await waitFor(() => !ga.link("beta"), 8000, "alpha to see the link close");
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual(gb.link("alpha"), undefined, "no reconnect once revoked");
    void a;
  });

  it("cleans up its files when stopped, and the log has no key material", async () => {
    const { a, ga } = await pair();
    await ga.stop();
    assert.strictEqual(fs.existsSync(gatewayFile(a.ws)), false);
    assert.strictEqual(fs.existsSync(path.join(a.ws, ".agent-bridge", "mesh", "gateway.pid")), false);
    const log = fs.readFileSync(logFile(a.ws), "utf8");
    assert.match(log, /gateway.started/);
    assert.match(log, /gateway.stopped/);
    const cfg = loadConfig(a.ws)!;
    for (const p of cfg.peers) assert.ok(!log.includes(p.pairingSecret) && !log.includes(p.publicKey), "no secret or key in the log");
    assert.strictEqual(fs.statSync(logFile(a.ws)).mode & 0o777, 0o600);
  });

  it("will not start when the mesh is off or was never set up", async () => {
    const a = node("alpha");
    await assert.rejects(() => new Gateway({ ws: a.ws }).start(), /switched off/);
    const bare = path.join(a.ws, "..", "nowhere");
    fs.mkdirSync(path.join(bare, ".agent-bridge"), { recursive: true });
    await assert.rejects(() => new Gateway({ ws: bare }).start(), /no mesh identity/);
  });
});
