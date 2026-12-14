// Regression tests for the independent review of the mesh (Codex, 2026-12): a remote
// seat taking a local seat's name, frames that crash the process, an oversized send that
// breaks the link, and queued messages that outlive the owner's settings.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeServers, linkPair, node, pairDirectly, sessionPair, waitFor } from "./helpers/mesh.js";
import { Link } from "../server/src/mesh/protocol.js";
import { Mirror } from "../server/src/mesh/mirror.js";
import { MeshError } from "../server/src/mesh/protocol.js";
import { RpcServer, makeAllow } from "../server/src/mesh/rpc.js";
import { loadConfig, proxyName, saveConfig, updateConfig, realLocalSeats, type MeshPeer } from "../server/src/mesh/config.js";
import { allMessages, listAgents, heartbeat, readInbox, sendMessage } from "../server/src/mailbox.js";

after(closeServers);

async function rig(caps: string[] = ["*"], policy?: object) {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b, caps, ["*"]);
  if (policy) fs.writeFileSync(path.join(b.ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const mirror = new Mirror({ ws: b.ws, getConfig: () => loadConfig(b.ws), getLink: () => undefined, log: () => {} });
  const rpc = new RpcServer({ ws: b.ws, getConfig: () => loadConfig(b.ws), mirror, log: () => {} });
  const peer = () => loadConfig(b.ws)!.peers.find((p) => p.alias === "alpha");
  const [la] = await linkPair(a, b, {}, { allow: makeAllow(peer), handle: rpc.handlerFor("alpha") });
  return { a, b, la, call: (op: string, args: unknown) => la.call(op, args) };
}

describe("review finding 1: a remote seat can not take a local seat's name", () => {
  it("the caller 'zoo' of peer 'alpha' is refused when a real local seat 'alpha-zoo' exists", async () => {
    const r = await rig(["*"], { lead: "alpha-zoo" });
    heartbeat(r.b.ws, "alpha-zoo", { host: "local-host", product: "Claude Code" }); // the real local lead
    heartbeat(r.b.ws, "worker", { host: "local-host" });
    await assert.rejects(
      () => r.call("reload", { as: "zoo", seat: "worker" }),
      (e: unknown) => e instanceof MeshError && e.code === "bad_request",
    );
    await assert.rejects(() => r.call("message", { id: crypto.randomUUID(), from: "zoo", to: "worker", body: "x" }), (e: unknown) => e instanceof MeshError);
    assert.deepStrictEqual(readInbox(r.b.ws, "worker"), []);
    assert.ok(realLocalSeats(r.b.ws).has("alpha-zoo"));
  });

  it("proxyName without a local seat of that name still works, and with one returns null", () => {
    const n = node("beta");
    const peer = { alias: "alpha" } as MeshPeer;
    assert.strictEqual(proxyName(peer, "zoo", "agent-bridge", n.ws), "alpha-zoo");
    heartbeat(n.ws, "alpha-zoo", { host: "local-host" });
    assert.strictEqual(proxyName(peer, "zoo", "agent-bridge", n.ws), null);
    heartbeat(n.ws, "alpha-claude", { host: "mesh:alpha" }); // a proxy record is not a local seat
    assert.strictEqual(proxyName(peer, "claude", "agent-bridge", n.ws), "alpha-claude");
  });

  it("pairing a peer whose alias would swallow an existing local seat is refused", () => {
    const a = node("alpha");
    const b = node("beta");
    heartbeat(a.ws, "beta-bob", { host: "local-host" });
    const peer: MeshPeer = { alias: "beta", fingerprint: b.identity.fingerprint, publicKey: b.identity.publicKey, pairingSecret: Buffer.alloc(32, 1).toString("base64"), caps: [], pairedAt: new Date().toISOString() };
    assert.throws(() => updateConfig(a.ws, (c) => ({ ...c, peers: [...c.peers, peer] })), /already has a seat named "beta-bob"/);
  });

  it("a seats mapping onto a local seat or another peer's name is refused; unchanged peers are not re-checked", () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    heartbeat(a.ws, "carl", { host: "local-host" });
    const peer = loadConfig(a.ws)!.peers[0];
    assert.throws(() => updateConfig(a.ws, (c) => ({ ...c, peers: [{ ...peer, seats: { zoo: "carl" } }] })), /already a seat of this workspace/);
    assert.throws(() => updateConfig(a.ws, (c) => ({ ...c, peers: [{ ...peer, seats: { zoo: "x", claude: "x" } }] })), /already uses/);
    // a collision that predates this change does not block an unrelated one
    heartbeat(a.ws, "beta-late", { host: "local-host" });
    assert.doesNotThrow(() => updateConfig(a.ws, (c) => ({ ...c, peers: c.peers.map((p) => ({ ...p, caps: ["message"] })) })));
    void saveConfig;
  });
});

describe("review finding 2: a deeply nested frame closes only that link", () => {
  it("does not crash the process, and the link closes with a logged violation", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const [sa, sb] = await sessionPair(a, b);
    const logs: string[] = [];
    const lb = new Link({ session: sb, identity: b.identity, allow: () => true, handle: async () => null, log: (_l, event) => logs.push(event) });
    let nested: unknown = "x";
    for (let i = 0; i < 3_000; i++) nested = { a: nested };
    // Forged: no valid signature is needed to reach the failing step.
    sa.conn.send({ t: "req", id: "deep", seq: 1, ts: Date.now(), sig: { mldsa: "AAAA", ed25519: "AAAA" }, op: "message", args: nested });
    await waitFor(() => lb.closed, 5000, "the link to close");
    assert.ok(logs.includes("link.violation"), JSON.stringify(logs));
    // This process is still running and a fresh link to the same peer works.
    const [x, y] = await linkPair(a, b, {}, { handle: async () => "pong" });
    assert.strictEqual(await x.call("message", {}), "pong");
    void y;
  });
});

describe("review finding 3: an oversized send does not consume a sequence number", () => {
  it("the next request still arrives, and an oversized result is answered with a bounded error", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const [la, lb] = await linkPair(a, b, {}, { handle: async (op) => (op === "message" ? "x".repeat(1_100_000) : "ok") });
    await assert.rejects(() => la.call("transcript", { big: "y".repeat(1_100_000) }), (e: unknown) => e instanceof MeshError && e.code === "bad_request");
    assert.strictEqual(await la.call("status", {}), "ok", "the sequence has no gap after the refused send");
    await assert.rejects(() => la.call("message", {}), (e: unknown) => e instanceof MeshError && /too large/.test(e.message));
    assert.strictEqual(await la.call("status", {}), "ok", "and none after an oversized reply");
    assert.strictEqual(lb.closed, false);
  });
});

/** alpha sends to beta through a Mirror with a controllable clock; beta's side just records what arrives. */
async function sender(opts: { broadcasts: boolean }) {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b);
  const cfg = loadConfig(a.ws)!;
  saveConfig(a.ws, { ...cfg, peers: cfg.peers.map((p) => ({ ...p, forwardBroadcasts: opts.broadcasts })) });
  let clock = Date.now();
  const holder: { link?: Link } = {};
  const mirror = new Mirror({ ws: a.ws, getConfig: () => loadConfig(a.ws), getLink: () => holder.link, log: () => {}, now: () => clock, pollMs: 50, retryMs: 100 });
  const received: Array<{ id: string; to: string }> = [];
  const connect = async () => {
    const [la] = await linkPair(a, b, {}, { handle: async (_op, args) => { received.push(args as { id: string; to: string }); return { delivered: true }; } });
    holder.link = la;
    mirror.linkUp("beta");
  };
  return { a, mirror, received, connect, advance: (ms: number) => { clock += ms; }, setBroadcasts: (on: boolean) => { const c = loadConfig(a.ws)!; saveConfig(a.ws, { ...c, peers: c.peers.map((p) => ({ ...p, forwardBroadcasts: on })) }); } };
}

describe("review finding 4: turning broadcasts off stops queued broadcasts", () => {
  it("a broadcast queued while the peer was away is dropped once forwarding is off", async () => {
    const t = await sender({ broadcasts: true });
    sendMessage(t.a.ws, "zoo", "*", "heads up");
    sendMessage(t.a.ws, "zoo", "beta-bob", "direct");
    t.mirror.scan();
    t.setBroadcasts(false);
    await t.connect();
    await waitFor(() => t.received.length >= 1, 5000, "the direct message");
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(t.received.map((m) => m.to), ["bob"], "only the direct message was sent");
    t.mirror.stop();
  });
});

describe("review finding 5: a queued message can not outlive the seven-day limit", () => {
  it("is dropped, and its sender told, when the peer returns after the limit", async () => {
    const t = await sender({ broadcasts: true });
    const m = sendMessage(t.a.ws, "zoo", "beta-bob", "old news");
    sendMessage(t.a.ws, "zoo", "*", "old broadcast");
    t.mirror.scan();
    t.advance(7 * 24 * 3600_000 + 60_000);
    await t.connect();
    await new Promise((r) => setTimeout(r, 400));
    assert.deepStrictEqual(t.received, [], "nothing stale was transmitted");
    const notices = readInbox(t.a.ws, "zoo");
    assert.ok(notices.some((n) => /waited more than 7 days/.test(n.body) && n.replyTo === m.id), JSON.stringify(notices.map((n) => n.body)));
    t.mirror.stop();
  });
});

describe("review round 2: the local-seat protection has no side door", () => {
  it("a bridge-generated reply can not label a real local seat as a mesh proxy", () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const mirror = new Mirror({ ws: b.ws, getConfig: () => loadConfig(b.ws), getLink: () => undefined, log: () => {} });
    heartbeat(b.ws, "alpha-zoo", { host: "local-host", product: "Claude Code" }); // a real local seat inside alpha's namespace
    const orig = sendMessage(b.ws, "carl", "alpha-zoo", "a request");
    const peer = loadConfig(b.ws)!.peers[0];
    assert.throws(
      () => mirror.handleInbound(peer, { id: "reply-0001", from: "agent-bridge", to: "carl", body: "CANCELLED by alpha", replyTo: orig.id }),
      (e: unknown) => e instanceof MeshError && e.code === "bad_request",
    );
    const rec = listAgents(b.ws).find((x) => x.name === "alpha-zoo")!;
    assert.strictEqual(rec.host, "local-host", "the local seat keeps its own host");
    assert.ok(realLocalSeats(b.ws).has("alpha-zoo"), "and is still recognised as local");
    assert.ok(!allMessages(b.ws).some((m) => m.via === "mesh:alpha"), "nothing was written under its name");
  });

  it("pairing a peer whose namespace holds another peer's mapped name is refused, whatever the order", () => {
    const a = node("alpha");
    const x = node("xray");
    const y = node("yank");
    const mk = (n: typeof x, extra: Partial<MeshPeer> = {}): MeshPeer => ({ alias: n.alias, fingerprint: n.identity.fingerprint, publicKey: n.identity.publicKey, pairingSecret: Buffer.alloc(32, 2).toString("base64"), caps: [], pairedAt: new Date().toISOString(), ...extra });
    updateConfig(a.ws, (c) => ({ ...c, enabled: true, peers: [mk(x, { seats: { boss: "yank-lead" } })] }));
    assert.throws(() => updateConfig(a.ws, (c) => ({ ...c, peers: [...c.peers, mk(y)] })), /inside the namespace of peer yank|already uses/);
    assert.deepStrictEqual(loadConfig(a.ws)!.peers.map((p) => p.alias), ["xray"], "the config was not changed");
    // and a hand-edited config that gets there anyway leaves both peers refused at runtime
    const cfg = { ...loadConfig(a.ws)!, peers: [...loadConfig(a.ws)!.peers, mk(y)] };
    assert.strictEqual(proxyName(cfg.peers[0], "boss", "agent-bridge", a.ws, cfg), null);
    assert.strictEqual(proxyName(cfg.peers[1], "lead", "agent-bridge", a.ws, cfg), null);
    assert.strictEqual(proxyName(cfg.peers[1], "other", "agent-bridge", a.ws, cfg), "yank-other");
  });
});
