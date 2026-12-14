// Mesh sub-task 4 (plan: mesh-plan.md): pairing. Pairing is the only place trust is
// created, so every refusal path is tested alongside the happy path.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import { channelPair, closeServers, node, type Node } from "./helpers/mesh.js";
import { InviteSession, acceptInvite, createInvite, decodeInvite, encodeInvite, type PairingContext } from "../server/src/mesh/pairing.js";
import { listPeers, revokePeer, setPeerCaps, initMesh } from "../server/src/mesh/admin.js";
import { DEFAULT_CAPS, loadConfig, parseCaps } from "../server/src/mesh/config.js";
import { workspace } from "./helpers/mesh.js";

after(closeServers);

function ctxOf(n: Node, confirm: PairingContext["confirm"], caps?: string[]): PairingContext {
  return { ws: n.ws, identity: n.identity, alias: n.alias, confirm, caps };
}

describe("mesh pairing: the invite", () => {
  const a = node("alpha");

  it("round trips and carries no public key, only its fingerprint", () => {
    const inv = createInvite({ identity: a.identity, alias: a.alias }, { hints: [{ host: "192.168.1.5", port: 4000 }] });
    const code = encodeInvite(inv);
    assert.match(code, /^abm1\./);
    assert.ok(code.length < 600, `invite is short (${code.length})`);
    assert.deepStrictEqual(decodeInvite(code), inv);
    assert.ok(!code.includes(a.identity.publicKey));
  });

  it("rejects anything damaged", () => {
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    assert.throws(() => decodeInvite("hello"), /not an agent-bridge mesh invite/);
    assert.throws(() => decodeInvite("abm1.!!!"), /damaged/);
    const bad = (patch: object) => "abm1." + Buffer.from(JSON.stringify({ ...inv, ...patch })).toString("base64url");
    assert.throws(() => decodeInvite(bad({ alias: "UPPER" })), /damaged/);
    assert.throws(() => decodeInvite(bad({ fp: "abc" })), /damaged/);
    assert.throws(() => decodeInvite(bad({ secret: "AAAA" })), /damaged/);
    assert.throws(() => decodeInvite(bad({ hints: [{ host: "a;b", port: 1 }] })), /damaged/);
    assert.throws(() => decodeInvite("abm1." + "A".repeat(5000)), /not an agent-bridge mesh invite/);
  });
});

describe("mesh pairing: two owners", () => {
  it("pairs when both owners confirm the same code, and stores matching peers", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const [dial, listen] = await channelPair();
    const seen: string[] = [];
    const session = new InviteSession(inv, ctxOf(a, async (sas) => (seen.push(sas), true), ["message"]));
    const [pa, pb] = await Promise.all([session.run(listen), acceptInvite(dial, ctxOf(b, async (sas) => (seen.push(sas), true)), inv)]);
    assert.strictEqual(seen.length, 2);
    assert.match(seen[0], /^\d{5}-\d{5}$/);
    assert.strictEqual(seen[0], seen[1], "both owners are shown the same code");

    assert.strictEqual(pa.alias, "beta");
    assert.strictEqual(pb.alias, "alpha");
    assert.strictEqual(pa.pairingSecret, pb.pairingSecret, "both sides derive the same per-pair secret");
    assert.notStrictEqual(pa.pairingSecret, inv.secret, "the per-pair secret is not the invite secret");
    assert.deepStrictEqual(pa.caps, ["message"], "the inviter's grant to the accepter");
    assert.deepStrictEqual(pb.caps, DEFAULT_CAPS, "the accepter's default grant");
    assert.strictEqual(loadConfig(a.ws)!.peers[0].fingerprint, b.identity.fingerprint);
    assert.strictEqual(loadConfig(b.ws)!.peers[0].fingerprint, a.identity.fingerprint);
    assert.ok(session.dead, "an invite is one use");
    await assert.rejects(() => session.run(listen), /no longer valid/);
  });

  it("stores nothing when either owner says the codes differ", async () => {
    for (const declines of ["inviter", "accepter"]) {
      const a = node("alpha");
      const b = node("beta");
      const inv = createInvite({ identity: a.identity, alias: a.alias });
      const [dial, listen] = await channelPair();
      const session = new InviteSession(inv, ctxOf(a, async () => declines !== "inviter"));
      const r = await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => declines !== "accepter"), inv)]);
      assert.ok(r.every((x) => x.status === "rejected"), `${declines} declined: both sides fail`);
      assert.deepStrictEqual(listPeers(a.ws), []);
      assert.deepStrictEqual(listPeers(b.ws), []);
    }
  });

  it("refuses a caller that does not hold the invite secret", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const forged = { ...inv, secret: Buffer.alloc(32, 7).toString("base64") };
    const [dial, listen] = await channelPair();
    let asked = 0;
    const session = new InviteSession(inv, ctxOf(a, async () => (asked++, true)));
    const r = await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => true), forged)]);
    assert.ok(r.every((x) => x.status === "rejected"));
    assert.strictEqual(asked, 0, "the inviter's owner is never asked to confirm a caller without the secret");
    assert.deepStrictEqual(listPeers(a.ws), []);
    assert.strictEqual(session.failed, 1);
  });

  it("refuses a caller that names a different invite id", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const other = createInvite({ identity: a.identity, alias: a.alias });
    const [dial, listen] = await channelPair();
    const session = new InviteSession(inv, ctxOf(a, async () => true));
    const r = await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => true), other)]);
    assert.ok(r.every((x) => x.status === "rejected"));
    assert.deepStrictEqual(listPeers(a.ws), []);
  });

  it("the accepter refuses an inviter whose key is not the one in the invite (stolen-invite impersonation)", async () => {
    const real = node("alpha");
    const impostor = node("alpha2");
    const b = node("beta");
    const inv = createInvite({ identity: real.identity, alias: real.alias });
    // The impostor knows the secret and the id (a leaked invite) but has its own key.
    const leaked = { ...inv };
    const [dial, listen] = await channelPair();
    const session = new InviteSession(leaked, ctxOf({ ...impostor, alias: "alpha" }, async () => true));
    const r = await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => true), inv)]);
    assert.ok(r.every((x) => x.status === "rejected"));
    assert.deepStrictEqual(listPeers(b.ws), []);
    assert.match(String((r[1] as PromiseRejectedResult).reason), /not the one that made this invite/);
  });

  it("refuses an expired invite on both sides", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = createInvite({ identity: a.identity, alias: a.alias }, { ttlMs: -1 });
    const [dial] = await channelPair();
    await assert.rejects(() => acceptInvite(dial, ctxOf(b, async () => true), inv), /expired/);
    const session = new InviteSession(inv, ctxOf(a, async () => true));
    assert.ok(session.dead);
  });

  it("dies after five failed attempts", async () => {
    const a = node("alpha");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const session = new InviteSession(inv, ctxOf(a, async () => true));
    for (let i = 0; i < 5; i++) {
      const b = node(`b${i}`);
      const [dial, listen] = await channelPair();
      await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => true), { ...inv, secret: Buffer.alloc(32, i + 1).toString("base64") })]);
    }
    assert.ok(session.dead);
    const b = node("beta");
    const [dial, listen] = await channelPair();
    const r = await Promise.allSettled([session.run(listen), acceptInvite(dial, ctxOf(b, async () => true), inv)]);
    assert.ok(r.every((x) => x.status === "rejected"), "even the right secret is refused once the invite is dead");
  });

  it("refuses before anyone is asked to compare codes when an alias is already taken", async () => {
    const a = node("alpha");
    const b = node("beta");
    // alpha already has a different peer called beta.
    const c = node("beta");
    const first = createInvite({ identity: a.identity, alias: a.alias });
    const [d1, l1] = await channelPair();
    await Promise.all([new InviteSession(first, ctxOf(a, async () => true)).run(l1), acceptInvite(d1, ctxOf(c, async () => true), first)]);

    const second = createInvite({ identity: a.identity, alias: a.alias });
    const [d2, l2] = await channelPair();
    let asked = 0;
    const r = await Promise.allSettled([new InviteSession(second, ctxOf(a, async () => (asked++, true))).run(l2), acceptInvite(d2, ctxOf(b, async () => (asked++, true)), second)]);
    assert.ok(r.every((x) => x.status === "rejected"));
    assert.strictEqual(asked, 0);
    assert.strictEqual(listPeers(a.ws).length, 1);
  });

  it("refuses two workspaces with the same alias", async () => {
    const a = node("same");
    const b = node("same");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const [dial] = await channelPair();
    await assert.rejects(() => acceptInvite(dial, ctxOf(b, async () => true), inv), /also called "same"/);
  });
});

describe("mesh admin", () => {
  it("init is idempotent for the same alias and refuses a different one", () => {
    const ws = workspace();
    const first = initMesh(ws, "alpha");
    assert.ok(first.created);
    const again = initMesh(ws, "alpha");
    assert.ok(!again.created);
    assert.strictEqual(again.identity.fingerprint, first.identity.fingerprint);
    assert.throws(() => initMesh(ws, "other"), /already "alpha"/);
    assert.throws(() => initMesh(workspace(), "Bad Alias"), /not valid/);
    assert.strictEqual(loadConfig(ws)!.enabled, false, "off until the owner starts the gateway");
  });

  it("caps parse, default deny of unknown operations, and apply; revoke removes", async () => {
    assert.deepStrictEqual(parseCaps("all"), ["*"]);
    assert.deepStrictEqual(parseCaps("none"), []);
    assert.deepStrictEqual(parseCaps("message, status,message"), ["message", "status"]);
    assert.throws(() => parseCaps("message,rm-rf"), /not a mesh operation/);

    const a = node("alpha");
    const b = node("beta");
    const inv = createInvite({ identity: a.identity, alias: a.alias });
    const [dial, listen] = await channelPair();
    await Promise.all([new InviteSession(inv, ctxOf(a, async () => true)).run(listen), acceptInvite(dial, ctxOf(b, async () => true), inv)]);
    assert.deepStrictEqual(setPeerCaps(a.ws, "beta", "decide,interrupt").caps, ["decide", "interrupt"]);
    assert.throws(() => setPeerCaps(a.ws, "nobody", "all"), /no peer/);
    assert.strictEqual(revokePeer(a.ws, "beta").alias, "beta");
    assert.deepStrictEqual(listPeers(a.ws), []);
    assert.throws(() => revokePeer(a.ws, "beta"), /no peer/);
  });
});
