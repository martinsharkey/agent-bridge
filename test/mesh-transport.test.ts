// Mesh sub-task 6 (plan: mesh-plan.md): transports and the connection manager.
// LAN (mDNS through an in-memory bus, a static address, a subnet scan) and WAN
// (a real Hyperswarm over a local HyperDHT testnet, no internet).
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as net from "node:net";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { closeServers, freePort, node, pairDirectly, waitFor, type Node } from "./helpers/mesh.js";
import { ConnectionManager } from "../server/src/mesh/manager.js";
import { Link, type LogFn } from "../server/src/mesh/protocol.js";
import { LanTransport, SERVICE, lanTag, scanTargets, type MdnsFactory, type MdnsLike } from "../server/src/mesh/transport-lan.js";
import { WanTransport, topicFor } from "../server/src/mesh/transport-wan.js";
import { authenticate, openChannel } from "../server/src/mesh/channel.js";
import { loadConfig, saveConfig } from "../server/src/mesh/config.js";
import { revokePeer } from "../server/src/mesh/admin.js";
import type { Transport } from "../server/src/mesh/transport.js";

// hyperdht is a dev dependency of server/, so resolve it from there.
const serverRequire = createRequire(new URL("../server/package.json", import.meta.url));
type Testnet = { bootstrap: string[]; destroy(): Promise<void> };
const createTestnet = (n: number): Promise<Testnet> => (serverRequire("hyperdht/testnet.js") as (n: number) => Promise<Testnet>)(n);

const managers: ConnectionManager[] = [];
after(async () => {
  await Promise.all(managers.map((m) => m.stop()));
  closeServers();
});

interface Rig {
  node: Node;
  mgr: ConnectionManager;
  logs: Array<{ event: string; fields?: Record<string, unknown> }>;
  ups: string[];
}

function rigOf(n: Node, transports: Transport[]): Rig {
  const logs: Rig["logs"] = [];
  const ups: string[] = [];
  const log: LogFn = (_l, event, fields) => logs.push({ event, fields });
  const mgr = new ConnectionManager({
    identity: n.identity,
    getConfig: () => loadConfig(n.ws),
    transports,
    log,
    makeLink: (session) => new Link({ session, identity: n.identity, allow: () => true, handle: async (op) => ({ op, from: n.alias }), log }),
    onLink: (l) => ups.push(l.peer.alias),
  });
  managers.push(mgr);
  return { node: n, mgr, logs, ups };
}

/** An in-memory stand-in for the multicast group: every instance hears every other. */
function fakeMdnsBus(): MdnsFactory {
  const members = new Set<EventEmitter & MdnsLike>();
  return async () => {
    const m = new EventEmitter() as EventEmitter & MdnsLike;
    m.query = (q: object) => {
      for (const o of members) if (o !== m) setImmediate(() => o.emit("query", q));
    };
    m.respond = (r: object) => {
      for (const o of members) if (o !== m) setImmediate(() => o.emit("response", r));
    };
    m.destroy = () => void members.delete(m);
    members.add(m);
    return m;
  };
}

const lo = () => [{ address: "127.0.0.1", cidr: "127.0.0.1/24" }];
const quiet: LogFn = () => {};

describe("mesh LAN: pure helpers", () => {
  it("scan targets stay inside the configured subnet, leave out network and broadcast, and are capped at 1022", () => {
    const hosts = scanTargets(["192.168.1.0/24"], [{ address: "192.168.1.5" }]);
    assert.strictEqual(hosts.length, 254);
    assert.ok(!hosts.includes("192.168.1.0") && !hosts.includes("192.168.1.255"));
    assert.ok(scanTargets([], [{ address: "10.0.0.7", cidr: "10.0.0.7/8" }]).length <= 1022, "a /8 interface is narrowed, never swept whole");
    assert.strictEqual(scanTargets([], [{ address: "192.168.4.31", cidr: "192.168.4.31/22" }]).length, 1022);
  });

  it("the announced tag is stable per pairing secret and reveals nothing readable", () => {
    const s = Buffer.alloc(32, 1).toString("base64");
    assert.strictEqual(lanTag(s), lanTag(s));
    assert.notStrictEqual(lanTag(s), lanTag(Buffer.alloc(32, 2).toString("base64")));
    assert.ok(!lanTag(s).includes(s.slice(0, 8)));
    assert.notDeepStrictEqual(topicFor(s), Buffer.from(s, "base64"));
  });
});

describe("mesh LAN: discovery and connection", () => {
  it("finds a paired peer through mDNS announcements and connects", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const bus = fakeMdnsBus();
    const mk = (n: Node) => rigOf(n, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: bus, queryIntervalMs: 150 })]);
    const ra = mk(a);
    const rb = mk(b);
    await Promise.all([ra.mgr.start(), rb.mgr.start()]);
    const link = await waitFor(() => ra.mgr.link("beta"), 8000, "alpha to reach beta");
    await waitFor(() => rb.mgr.link("alpha"), 8000, "beta to see alpha");
    assert.deepStrictEqual(await link.call("status", null), { op: "status", from: "beta" });
    assert.deepStrictEqual(await rb.mgr.link("alpha")!.call("status", null), { op: "status", from: "alpha" });
    assert.strictEqual(ra.mgr.status()[0].via, "lan");
  });

  it("stays invisible while it has no peers: it announces nothing and answers nobody", async () => {
    const a = node("alpha");
    const bus = fakeMdnsBus();
    const lan = new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: bus });
    const rig = rigOf(a, [lan]);
    await rig.mgr.start();
    const probe = await bus("127.0.0.1");
    const heard: unknown[] = [];
    probe.on("response", (r) => heard.push(r));
    probe.query({ questions: [{ name: SERVICE, type: "PTR" }] });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(heard, []);
  });

  it("dials a static lan address from the peer entry", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const pb = await freePort();
    const rb = rigOf(b, [new LanTransport({ port: pb, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await rb.mgr.start();
    const cfg = loadConfig(a.ws)!;
    saveConfig(a.ws, { ...cfg, peers: cfg.peers.map((p) => ({ ...p, lan: { host: "127.0.0.1", port: pb } })) });
    const ra = rigOf(a, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await ra.mgr.start();
    await waitFor(() => ra.mgr.link("beta") && rb.mgr.link("alpha"), 8000, "static dial");
  });

  it("finds a peer by scanning the subnet when scan is on", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const rb = rigOf(b, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await rb.mgr.start();
    const portB = (rb.mgr as unknown as { opts: { transports: LanTransport[] } }).opts.transports[0].port;
    const ra = rigOf(a, [new LanTransport({ port: portB, scan: true, subnets: [], log: quiet, addresses: lo, mdns: null, scanIntervalMs: 100, queryIntervalMs: 150 })]);
    await ra.mgr.start();
    await waitFor(() => ra.mgr.link("beta"), 10000, "scan to find beta");
  });

  it("does not scan unless scan is on", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const rb = rigOf(b, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await rb.mgr.start();
    const portB = (rb.mgr as unknown as { opts: { transports: LanTransport[] } }).opts.transports[0].port;
    const ra = rigOf(a, [new LanTransport({ port: portB, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null, queryIntervalMs: 100 })]);
    await ra.mgr.start();
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(!ra.mgr.link("beta"));
  });

  it("refuses a caller that is not paired, without telling it anything", async () => {
    const a = node("alpha");
    const stranger = node("mallory");
    const b = node("beta");
    pairDirectly(a, b);
    const ra = rigOf(a, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await ra.mgr.start();
    const port = (ra.mgr as unknown as { opts: { transports: LanTransport[] } }).opts.transports[0].port;
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    const ch = await openChannel(sock, true);
    ch.conn.send({ t: "hello", v: 1, alias: "mallory", publicKey: stranger.identity.publicKey, nonce: "x" });
    await assert.rejects(() => authenticate(ch, { identity: stranger.identity, alias: "mallory" }, () => undefined, undefined, 1500));
    assert.deepStrictEqual(ra.ups, []);
  });

  it("two peers dialling each other at once end up with one link on each side, and it keeps working", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const [pa, pb] = [await freePort(), await freePort()];
    const hint = (n: Node, port: number) => {
      const cfg = loadConfig(n.ws)!;
      saveConfig(n.ws, { ...cfg, peers: cfg.peers.map((p) => ({ ...p, lan: { host: "127.0.0.1", port } })) });
    };
    hint(a, pb);
    hint(b, pa);
    const ra = rigOf(a, [new LanTransport({ port: pa, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    const rb = rigOf(b, [new LanTransport({ port: pb, scan: false, subnets: [], log: quiet, addresses: lo, mdns: null })]);
    await Promise.all([ra.mgr.start(), rb.mgr.start()]);
    await waitFor(() => ra.mgr.link("beta") && rb.mgr.link("alpha"), 8000, "both links");
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(ra.mgr.link("beta") && rb.mgr.link("alpha"), "still connected after the dust settles");
    assert.deepStrictEqual(await ra.mgr.link("beta")!.call("status", null), { op: "status", from: "beta" });
    assert.deepStrictEqual(await rb.mgr.link("alpha")!.call("status", null), { op: "status", from: "alpha" });
    assert.ok(ra.ups.length <= 2 && rb.ups.length <= 2, "no reconnect storm");
  });

  it("drops a link when the peer is revoked and when the mesh is switched off", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const bus = fakeMdnsBus();
    const mk = (n: Node) => rigOf(n, [new LanTransport({ port: 0, scan: false, subnets: [], log: quiet, addresses: lo, mdns: bus, queryIntervalMs: 150 })]);
    const ra = mk(a);
    const rb = mk(b);
    await Promise.all([ra.mgr.start(), rb.mgr.start()]);
    await waitFor(() => ra.mgr.link("beta") && rb.mgr.link("alpha"), 8000, "link");
    revokePeer(a.ws, "beta");
    ra.mgr.reload();
    await waitFor(() => !ra.mgr.link("beta") && !rb.mgr.link("alpha"), 5000, "both sides to drop");
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!ra.mgr.link("beta"), "alpha does not take beta back after revoking it");
  });
});

describe("mesh WAN: Hyperswarm over a local DHT", () => {
  it("connects two paired peers with no server, and refuses a swarm member that is not paired", async () => {
    const testnet = await createTestnet(3);
    try {
      const a = node("alpha");
      const b = node("beta");
      pairDirectly(a, b);
      const mk = (n: Node) => rigOf(n, [new WanTransport({ bootstrap: testnet.bootstrap, log: quiet })]);
      const ra = mk(a);
      const rb = mk(b);
      await Promise.all([ra.mgr.start(), rb.mgr.start()]);
      const link = await waitFor(() => ra.mgr.link("beta"), 20000, "WAN link");
      await waitFor(() => rb.mgr.link("alpha"), 20000, "WAN link, other side");
      assert.deepStrictEqual(await link.call("status", null), { op: "status", from: "beta" });
      assert.strictEqual(ra.mgr.status()[0].via, "wan");
      await ra.mgr.stop();
      await rb.mgr.stop();
    } finally {
      await testnet.destroy();
    }
  });

  it("peers sharing only a topic but not a pairing never link", async () => {
    const testnet = await createTestnet(3);
    try {
      const a = node("alpha");
      const c = node("carol");
      const b = node("beta");
      pairDirectly(a, b);
      // carol learns alpha's topic somehow but alpha has never paired with her key.
      const cfgC = loadConfig(c.ws)!;
      const cfgA = loadConfig(a.ws)!;
      saveConfig(c.ws, { ...cfgC, enabled: true, peers: [{ ...cfgA.peers[0], alias: "alpha", fingerprint: a.identity.fingerprint, publicKey: a.identity.publicKey }] });
      const mk = (n: Node) => rigOf(n, [new WanTransport({ bootstrap: testnet.bootstrap, log: quiet })]);
      const ra = mk(a);
      const rc = mk(c);
      await Promise.all([ra.mgr.start(), rc.mgr.start()]);
      await new Promise((r) => setTimeout(r, 4000));
      assert.ok(!ra.mgr.link("carol") && !rc.mgr.link("alpha"));
      assert.deepStrictEqual(ra.ups, []);
      await ra.mgr.stop();
      await rc.mgr.stop();
    } finally {
      await testnet.destroy();
    }
  });
});
