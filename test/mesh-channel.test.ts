// Mesh sub-task 3 (plan: mesh-plan.md): the post-quantum secure channel.
// Identity (ML-DSA-65 + Ed25519 hybrid), the throwaway certificate, TLS 1.3 with
// the hybrid X25519MLKEM768 group only, and the mutual hello bound to the TLS
// exporter. Every negative case here must FAIL CLOSED.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import { mkdtemp } from "./helpers/temp-dir.js";
import { makeThrowawayCredentials } from "../server/src/mesh/cert.js";
import { createIdentity, loadIdentity, verifyHybrid, assertPostQuantum, fingerprintOf, parsePublicKey, TLS_GROUP, TLS_CIPHER } from "../server/src/mesh/identity.js";
import { openChannel, authenticate, type PeerLookup } from "../server/src/mesh/channel.js";
import type { MeshPeer } from "../server/src/mesh/config.js";

function workspace(): string {
  const w = mkdtemp("ab-mesh-chan-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
}

function peerOf(alias: string, id: { publicKey: string; fingerprint: string }): MeshPeer {
  return { alias, fingerprint: id.fingerprint, publicKey: id.publicKey, pairingSecret: crypto.randomBytes(32).toString("base64"), caps: [], pairedAt: new Date().toISOString() };
}

const servers: net.Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

/** A TCP server whose connections are handed to `onConn`; returns its port. */
async function listen(onConn: (s: net.Socket) => void): Promise<number> {
  const srv = net.createServer(onConn);
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return (srv.address() as net.AddressInfo).port;
}

describe("mesh: post-quantum prerequisites", () => {
  it("this Node can do ML-DSA-65 and the hybrid TLS group", () => {
    assertPostQuantum();
  });
});

describe("mesh: the throwaway certificate", () => {
  it("parses as an X.509 certificate and carries an Ed25519 key", () => {
    const c = makeThrowawayCredentials();
    const x = new crypto.X509Certificate(c.cert);
    assert.match(x.subject, /agent-bridge-mesh/);
    assert.strictEqual(x.publicKey.asymmetricKeyType, "ed25519");
    assert.ok(new Date(x.validTo).getTime() > Date.now());
    assert.ok(new Date(x.validFrom).getTime() < Date.now());
    assert.ok(x.verify(x.publicKey), "self-signed: the signature verifies");
    crypto.createPrivateKey(c.key);
  });
});

describe("mesh: hybrid identity", () => {
  const ws = workspace();
  const id = createIdentity(ws);

  it("is stored owner-only and reloads to the same fingerprint", () => {
    const file = path.join(ws, ".agent-bridge", "mesh", "identity.json");
    if (process.platform !== "win32") assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(loadIdentity(ws).fingerprint, id.fingerprint);
    assert.match(id.fingerprint, /^[0-9a-f]{96}$/);
    assert.strictEqual(fingerprintOf(id.publicKey), id.fingerprint);
    parsePublicKey(id.publicKey);
  });

  it("refuses to overwrite an existing identity", () => {
    assert.throws(() => createIdentity(ws), /already has a mesh identity/);
  });

  it("refuses a key file other users can read", () => {
    if (process.platform === "win32") return;
    const file = path.join(ws, ".agent-bridge", "mesh", "identity.json");
    fs.chmodSync(file, 0o644);
    assert.throws(() => loadIdentity(ws), /readable by other users/);
    fs.chmodSync(file, 0o600);
  });

  it("verifies only when BOTH the ML-DSA-65 and the Ed25519 signatures are valid", () => {
    const data = Buffer.from("payload");
    const sig = id.sign("test", data);
    assert.ok(verifyHybrid(id.publicKey, "test", data, sig));
    assert.ok(!verifyHybrid(id.publicKey, "test", Buffer.from("payloae"), sig), "tampered data");
    assert.ok(!verifyHybrid(id.publicKey, "other", data, sig), "different context");
    const flip = (b64: string) => { const b = Buffer.from(b64, "base64"); b[5] ^= 1; return b.toString("base64"); };
    assert.ok(!verifyHybrid(id.publicKey, "test", data, { ...sig, mldsa: flip(sig.mldsa) }), "bad ML-DSA part alone");
    assert.ok(!verifyHybrid(id.publicKey, "test", data, { ...sig, ed25519: flip(sig.ed25519) }), "bad Ed25519 part alone");
    const other = createIdentity(workspace());
    assert.ok(!verifyHybrid(other.publicKey, "test", data, sig), "another identity's key");
    assert.ok(!verifyHybrid("not a key", "test", data, sig));
  });
});

describe("mesh: TLS 1.3 hybrid channel and hello", () => {
  const a = createIdentity(workspace());
  const b = createIdentity(workspace());
  const stranger = createIdentity(workspace());
  const bAsSeenByA = peerOf("beta", b);
  const aAsSeenByB = peerOf("alpha", a);
  const lookupA: PeerLookup = (fp) => (fp === bAsSeenByA.fingerprint ? bAsSeenByA : undefined);
  const lookupB: PeerLookup = (fp) => (fp === aAsSeenByB.fingerprint ? aAsSeenByB : undefined);

  async function serverSide(lookup: PeerLookup, me: { identity: typeof a; alias: string }, sink: { result?: unknown; error?: Error }): Promise<number> {
    return listen((sock) => {
      openChannel(sock, false)
        .then((ch) => authenticate(ch, me, lookup))
        .then((s) => { sink.result = s; })
        .catch((e) => { sink.error = e; sock.destroy(); });
    });
  }

  it("connects over hybrid post-quantum TLS 1.3 and authenticates both ways", async () => {
    const sink: { result?: any; error?: Error } = {};
    const port = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    const sock = net.connect(port, "127.0.0.1");
    const ch = await openChannel(sock, true);
    assert.strictEqual(ch.conn.socket.getProtocol(), "TLSv1.3");
    assert.strictEqual(ch.conn.socket.getCipher().name, TLS_CIPHER);
    assert.strictEqual(ch.conn.socket.getEphemeralKeyInfo()?.name, TLS_GROUP);
    const session = await authenticate(ch, { identity: a, alias: "alpha" }, lookupA, bAsSeenByA);
    assert.strictEqual(session.peer.alias, "beta");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sink.result, `server side should have authenticated (${sink.error?.message})`);
    assert.strictEqual(sink.result.peer.alias, "alpha");
    assert.strictEqual(sink.result.sid, session.sid, "both ends derive the same session id");
    ch.conn.close();
  });

  it("refuses a client that offers only a classical key exchange (fails closed)", async () => {
    const sink: { result?: any; error?: Error } = {};
    const port = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    const err = await new Promise<Error>((resolve) => {
      const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, minVersion: "TLSv1.3", ecdhCurve: "X25519" });
      s.once("secureConnect", () => resolve(new Error("classical handshake unexpectedly succeeded")));
      s.once("error", (e) => resolve(e));
    });
    assert.match(String(err.message), /handshake|alert|ssl/i);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!sink.result);
  });

  it("refuses TLS 1.2", async () => {
    const sink: { result?: any; error?: Error } = {};
    const port = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    const err = await new Promise<Error>((resolve) => {
      const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, maxVersion: "TLSv1.2" });
      s.once("secureConnect", () => resolve(new Error("TLS 1.2 unexpectedly succeeded")));
      s.once("error", (e) => resolve(e));
    });
    assert.match(String(err.message), /handshake|alert|protocol|ssl/i);
  });

  it("closes an unpaired caller without sending it a byte", async () => {
    const sink: { result?: any; error?: Error } = {};
    const port = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    const sock = net.connect(port, "127.0.0.1");
    const ch = await openChannel(sock, true);
    const strangerSeenByNobody: PeerLookup = () => undefined;
    // The stranger sends its hello; the server must close, not answer.
    const attempt = authenticate(ch, { identity: stranger, alias: "mallory" }, strangerSeenByNobody, bAsSeenByA, 1500);
    await assert.rejects(attempt);
    assert.ok(sink.error, "the server rejected the unpaired key");
    assert.match(sink.error!.message, /unpaired key/);
    ch.conn.close();
  });

  it("refuses a peer that presents a paired alias with a different key", async () => {
    const sink: { result?: any; error?: Error } = {};
    const port = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    const sock = net.connect(port, "127.0.0.1");
    const ch = await openChannel(sock, true);
    // mallory claims to be alpha but holds her own key: the server does not know that fingerprint.
    await assert.rejects(authenticate(ch, { identity: stranger, alias: "alpha" }, () => bAsSeenByA, bAsSeenByA, 1500));
    assert.ok(sink.error);
    ch.conn.close();
  });

  it("defeats a man in the middle that terminates TLS on both legs (exporter binding)", async () => {
    const sink: { result?: any; error?: Error } = {};
    const realPort = await serverSide(lookupB, { identity: b, alias: "beta" }, sink);
    // The attacker accepts alpha's connection, opens its own to beta, and relays hello and auth frames verbatim.
    const mitmPort = await listen((fromAlpha) => {
      openChannel(fromAlpha, false).then((left) => {
        const toBeta = net.connect(realPort, "127.0.0.1");
        openChannel(toBeta, true).then((right) => {
          left.conn.setHandler((f) => { try { right.conn.send(f); } catch { /* closed */ } });
          right.conn.setHandler((f) => { try { left.conn.send(f); } catch { /* closed */ } });
        }).catch(() => fromAlpha.destroy());
      }).catch(() => fromAlpha.destroy());
    });
    const sock = net.connect(mitmPort, "127.0.0.1");
    const ch = await openChannel(sock, true);
    await assert.rejects(authenticate(ch, { identity: a, alias: "alpha" }, lookupA, bAsSeenByA, 3000));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!sink.result, "beta must not accept the relayed signature");
    assert.match(String(sink.error?.message ?? ""), /signature did not verify/);
    ch.conn.close();
  });
});
