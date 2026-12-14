/**
 * server/src/mesh/channel.ts
 *
 * The secure channel every mesh link uses, over the LAN (a TCP socket) and the
 * WAN (a Hyperswarm stream) alike.
 *
 *   1. TLS 1.3 ONLY, key exchange group ONLY the hybrid X25519MLKEM768
 *      (X25519 + ML-KEM-768, NIST FIPS 203), cipher ONLY TLS_AES_256_GCM_SHA384.
 *      A peer that cannot do that is refused: there is no weaker fallback.
 *      Quantum-safe confidentiality: traffic recorded today cannot be read later.
 *   2. A throwaway self-signed certificate (cert.ts) that is NEVER trusted.
 *   3. An application-layer mutual `hello`: each side signs, with its hybrid
 *      ML-DSA-65 + Ed25519 identity, a transcript that includes the RFC 5705 TLS
 *      exporter value, both aliases and fresh nonces. A man in the middle who
 *      terminates TLS on both legs gets different exporter values and fails.
 *      Peers are pinned by the SHA-384 of their public bundle, written at
 *      pairing; there is no certificate authority and no trust on first use.
 *
 * An unpaired caller learns nothing: the server answers only after the client's
 * `hello` names a paired key, and otherwise closes without a byte.
 *
 * Doc basis: Node 24 tls (TLSSocket, exportKeyingMaterial, ecdhCurve, ciphers),
 * checked against the installed Node in docs/mesh-spike-notes.md.
 */
import * as crypto from "node:crypto";
import * as tls from "node:tls";
import { Duplex } from "node:stream";
import { makeThrowawayCredentials, type TlsCredentials } from "./cert.js";
import { TLS_CIPHER, TLS_GROUP, canonicalJson, fingerprintOf, safeEqual, verifyHybrid, type Identity, type HybridSignature } from "./identity.js";
import type { MeshPeer } from "./config.js";

export const MAX_FRAME_BYTES = 1_048_576;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
const EXPORTER_LABEL = "EXPERIMENTAL agent-bridge mesh v1";

const TLS_COMMON = {
  minVersion: "TLSv1.3" as const,
  maxVersion: "TLSv1.3" as const,
  ciphers: TLS_CIPHER,
  ecdhCurve: TLS_GROUP,
};

/**
 * Wrap any stream that emits 'data' and has write/end (Hyperswarm's streamx
 * stream) as a Node Duplex. Handing a streamx stream straight to `tls` stalls
 * after the first flight (found in the spike), so every non-net transport goes
 * through this.
 */
export function toNodeDuplex(raw: {
  on(ev: string, fn: (...a: any[]) => void): unknown;
  once(ev: string, fn: (...a: any[]) => void): unknown;
  write(chunk: Buffer): boolean | void;
  end(): unknown;
  destroy?(err?: Error): unknown;
  pause?(): unknown;
  resume?(): unknown;
}): Duplex {
  const d = new Duplex({
    read() {
      raw.resume?.();
    },
    write(chunk, _enc, cb) {
      if (raw.write(chunk) === false) raw.once("drain", () => cb());
      else cb();
    },
    final(cb) {
      raw.end();
      cb();
    },
    destroy(err, cb) {
      raw.destroy?.(err ?? undefined);
      cb(err);
    },
  });
  raw.on("data", (c: Buffer) => {
    if (!d.push(c)) raw.pause?.();
  });
  raw.on("end", () => d.push(null));
  raw.on("error", (e: Error) => d.destroy(e));
  raw.on("close", () => d.destroy());
  return d;
}

/** Length-prefixed JSON frames over a TLS socket. */
export class FrameConn {
  private buf: Buffer = Buffer.alloc(0);
  private queue: unknown[] = [];
  private waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private handler: ((frame: unknown) => void) | null = null;
  private closedErr: Error | null = null;
  private closeHandlers: Array<() => void> = [];

  constructor(public readonly socket: tls.TLSSocket) {
    socket.on("data", (c: Buffer) => this.onData(c));
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("connection closed")));
    socket.setNoDelay?.(true);
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 4) return;
      const n = this.buf.readUInt32BE(0);
      if (n === 0 || n > MAX_FRAME_BYTES) {
        this.fail(new Error("frame size out of range"));
        this.socket.destroy();
        return;
      }
      if (this.buf.length < 4 + n) return;
      const body = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      let frame: unknown;
      try {
        frame = JSON.parse(body.toString("utf8"));
      } catch {
        this.fail(new Error("frame is not JSON"));
        this.socket.destroy();
        return;
      }
      this.deliver(frame);
    }
  }

  private deliver(frame: unknown): void {
    if (this.handler) {
      try {
        this.handler(frame);
      } catch {
        /* a handler error must not tear the link down */
      }
      return;
    }
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  private fail(e: Error): void {
    if (this.closedErr) return;
    this.closedErr = e;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(e);
    }
    for (const h of this.closeHandlers) {
      try {
        h();
      } catch {
        /* ignore */
      }
    }
  }

  get closed(): boolean {
    return this.closedErr !== null;
  }
  onClose(fn: () => void): void {
    if (this.closedErr) fn();
    else this.closeHandlers.push(fn);
  }

  send(frame: unknown): void {
    if (this.closedErr) throw new Error("connection closed");
    const body = Buffer.from(JSON.stringify(frame), "utf8");
    if (body.length > MAX_FRAME_BYTES) throw new Error("frame too large");
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    this.socket.write(Buffer.concat([head, body]));
  }

  /** The next frame, or a rejection on timeout or close. Used only during the handshake. */
  read(timeoutMs: number): Promise<unknown> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error("handshake timed out"));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  /** From now on every frame goes to `fn`. Frames already queued are delivered first. */
  setHandler(fn: (frame: unknown) => void): void {
    this.handler = fn;
    while (this.queue.length > 0) this.deliver(this.queue.shift());
  }

  close(): void {
    this.socket.destroy();
  }
}

export interface SecureChannel {
  conn: FrameConn;
  /** Both ends derive the same 32 bytes from the TLS session (RFC 5705). */
  exporter: Buffer;
  initiator: boolean;
}

let cachedCreds: TlsCredentials | null = null;
function credentials(): TlsCredentials {
  // One throwaway certificate per process, renewed daily.
  if (!cachedCreds || (cachedCreds as TlsCredentials & { at?: number }).at! < Date.now() - 86_400_000) {
    cachedCreds = Object.assign(makeThrowawayCredentials(), { at: Date.now() });
  }
  return cachedCreds;
}

function checkNegotiated(sock: tls.TLSSocket, initiator: boolean): void {
  if (sock.getProtocol() !== "TLSv1.3") throw new Error("TLS 1.3 was not negotiated");
  if (sock.getCipher()?.name !== TLS_CIPHER) throw new Error("unexpected TLS cipher suite");
  // Only the client can read the negotiated group; the server was configured with
  // the one group, so a completed handshake on its side is the hybrid.
  if (initiator && (sock.getEphemeralKeyInfo?.() as { name?: string } | null)?.name !== TLS_GROUP) throw new Error(`the ${TLS_GROUP} key exchange was not negotiated`);
}

/**
 * Run TLS 1.3 (hybrid post-quantum) over `duplex`. `initiator` is the TLS
 * client. Rejects on any failure, including a peer that offers only classical
 * key exchange.
 */
export function openChannel(duplex: Duplex, initiator: boolean, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<SecureChannel> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, sock?: tls.TLSSocket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err || !sock) {
        duplex.destroy();
        reject(err ?? new Error("TLS failed"));
        return;
      }
      try {
        checkNegotiated(sock, initiator);
        const exporter = (sock as unknown as { exportKeyingMaterial(len: number, label: string): Buffer }).exportKeyingMaterial(32, EXPORTER_LABEL);
        resolve({ conn: new FrameConn(sock), exporter, initiator });
      } catch (e) {
        sock.destroy();
        reject(e as Error);
      }
    };
    const timer = setTimeout(() => done(new Error("TLS handshake timed out")), timeoutMs);
    duplex.on("error", (e) => done(e));
    duplex.on("close", () => done(new Error("connection closed during TLS")));
    if (initiator) {
      const sock = tls.connect({ ...TLS_COMMON, socket: duplex, rejectUnauthorized: false });
      sock.once("secureConnect", () => done(null, sock));
      sock.once("error", (e) => done(e));
    } else {
      const creds = credentials();
      const server = tls.createServer({ ...TLS_COMMON, key: creds.key, cert: creds.cert }, (sock) => done(null, sock));
      server.on("tlsClientError", (e) => done(e));
      server.emit("connection", duplex);
    }
  });
}

// --- the application-layer hello ---------------------------------------------

export interface Resolved {
  peer: MeshPeer;
}
export type PeerLookup = (fingerprint: string) => MeshPeer | undefined;

export interface AuthedSession {
  conn: FrameConn;
  peer: MeshPeer;
  /** Session id: SHA-256 of the exporter, hex. Bound into every frame signature. */
  sid: string;
}

interface HelloFrame {
  t: "hello";
  v: 1;
  alias: string;
  publicKey: string;
  nonce: string;
}
interface AuthFrame {
  t: "auth";
  sig: HybridSignature;
}

function isHello(x: unknown): x is HelloFrame {
  const h = x as Record<string, unknown>;
  return !!h && h.t === "hello" && h.v === 1 && typeof h.alias === "string" && typeof h.publicKey === "string" && typeof h.nonce === "string" && h.publicKey.length < 20_000 && h.nonce.length < 100;
}
function isAuth(x: unknown): x is AuthFrame {
  const a = x as Record<string, unknown>;
  return !!a && a.t === "auth" && !!a.sig && typeof (a.sig as HybridSignature).mldsa === "string" && typeof (a.sig as HybridSignature).ed25519 === "string";
}

function transcript(exporter: Buffer, client: { alias: string; fp: string; nonce: string }, server: { alias: string; fp: string; nonce: string }): Buffer {
  return Buffer.from(canonicalJson({ ctx: "hello", ekm: exporter.toString("base64"), client, server }), "utf8");
}

/**
 * Prove identity both ways over an open channel. Resolves with the paired peer,
 * or rejects (the caller then drops the link). `expected` is the peer the caller
 * meant to reach, when it knows; a different key is refused.
 */
export async function authenticate(
  ch: SecureChannel,
  me: { identity: Identity; alias: string },
  lookup: PeerLookup,
  expected?: MeshPeer,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
): Promise<AuthedSession> {
  const { conn } = ch;
  const myNonce = crypto.randomBytes(32).toString("base64");
  const mine: HelloFrame = { t: "hello", v: 1, alias: me.alias, publicKey: me.identity.publicKey, nonce: myNonce };
  let theirs: HelloFrame;
  let peer: MeshPeer | undefined;

  const accept = (h: HelloFrame): MeshPeer => {
    const fp = fingerprintOf(h.publicKey);
    const p = lookup(fp);
    if (!p) throw new Error("unpaired key");
    if (expected && !safeEqual(expected.fingerprint, p.fingerprint)) throw new Error("not the expected peer");
    if (p.alias !== h.alias) throw new Error("alias does not match the pairing");
    if (!safeEqual(fingerprintOf(p.publicKey), fp)) throw new Error("key does not match the pairing");
    return p;
  };

  if (ch.initiator) {
    conn.send(mine);
    const r = await conn.read(timeoutMs);
    if (!isHello(r)) throw new Error("bad hello");
    theirs = r;
    peer = accept(theirs);
  } else {
    const r = await conn.read(timeoutMs);
    if (!isHello(r)) throw new Error("bad hello");
    theirs = r;
    peer = accept(theirs); // an unpaired caller is closed here, before we say anything
    conn.send(mine);
  }

  const c = ch.initiator ? { alias: mine.alias, fp: me.identity.fingerprint, nonce: mine.nonce } : { alias: theirs.alias, fp: fingerprintOf(theirs.publicKey), nonce: theirs.nonce };
  const s = ch.initiator ? { alias: theirs.alias, fp: fingerprintOf(theirs.publicKey), nonce: theirs.nonce } : { alias: mine.alias, fp: me.identity.fingerprint, nonce: mine.nonce };
  const t = transcript(ch.exporter, c, s);
  conn.send({ t: "auth", sig: me.identity.sign("hello", t) } satisfies AuthFrame);
  const a = await conn.read(timeoutMs);
  if (!isAuth(a)) throw new Error("bad auth");
  if (!verifyHybrid(peer.publicKey, "hello", t, a.sig)) throw new Error("peer signature did not verify");
  return { conn, peer, sid: crypto.createHash("sha256").update(ch.exporter).digest("hex") };
}
