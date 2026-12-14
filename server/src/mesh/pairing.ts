/**
 * server/src/mesh/pairing.ts
 *
 * How two workspaces become peers. Pairing is the only place trust is created,
 * so it is deliberately a two-person act:
 *
 *   1. The inviter makes an INVITE: its alias, the SHA-384 fingerprint of its
 *      public key, a fresh 256-bit secret, an id, an expiry and optional LAN
 *      hints. The invite goes to the other owner over any channel they trust
 *      (it is short; the public key itself is not in it).
 *   2. The accepter dials, runs the hybrid post-quantum TLS channel, and the two
 *      sides prove they hold the invite secret with an HMAC-SHA384 over the TLS
 *      exporter value, and prove they hold their identity keys with hybrid
 *      ML-DSA-65 + Ed25519 signatures over the same transcript.
 *   3. Both screens show a short authentication string (SAS) derived from the
 *      transcript. BOTH owners confirm it matches. A man in the middle, even one
 *      who stole the invite, produces a different SAS on each leg.
 *   4. Only then is the peer written to config.json: the other side's key
 *      fingerprint, its alias, a per-pair secret derived with HKDF from the
 *      invite secret and the TLS exporter, and the capabilities granted to it.
 *
 * The invite is one use, expires, and dies after a few failed attempts.
 */
import * as crypto from "node:crypto";
import { ALIAS_RE, DEFAULT_CAPS, loadConfig, updateConfig, type MeshPeer } from "./config.js";
import { FrameConn, type SecureChannel } from "./channel.js";
import { canonicalJson, fingerprintOf, parsePublicKey, safeEqual, verifyHybrid, type HybridSignature, type Identity } from "./identity.js";

export const INVITE_PREFIX = "abm1.";
export const INVITE_TTL_MS = 15 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const STEP_TIMEOUT_MS = 10_000;
/** Time one owner may take to read out and confirm the SAS to the other. */
export const CONFIRM_TIMEOUT_MS = 5 * 60_000;

export interface Invite {
  v: 1;
  id: string;
  alias: string;
  /** Fingerprint of the inviter's public key bundle. */
  fp: string;
  /** 32 random bytes, base64. Never leaves the two owners' hands. */
  secret: string;
  /** Epoch ms. */
  exp: number;
  hints: Array<{ host: string; port: number }>;
}

const b64u = (b: Buffer): string => b.toString("base64url");

export function encodeInvite(i: Invite): string {
  return INVITE_PREFIX + b64u(Buffer.from(JSON.stringify(i), "utf8"));
}

export function decodeInvite(code: string): Invite {
  const t = code.trim();
  if (!t.startsWith(INVITE_PREFIX) || t.length > 4096) throw new Error("that is not an agent-bridge mesh invite");
  let o: unknown;
  try {
    o = JSON.parse(Buffer.from(t.slice(INVITE_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("that invite is damaged");
  }
  const i = o as Record<string, unknown>;
  const ok =
    !!i &&
    i.v === 1 &&
    typeof i.id === "string" && /^[A-Za-z0-9_-]{22}$/.test(i.id) &&
    typeof i.alias === "string" && ALIAS_RE.test(i.alias) &&
    typeof i.fp === "string" && /^[0-9a-f]{96}$/.test(i.fp) &&
    typeof i.secret === "string" && Buffer.from(i.secret, "base64").length === 32 &&
    typeof i.exp === "number" && Number.isFinite(i.exp) &&
    Array.isArray(i.hints) && i.hints.length <= 8 &&
    i.hints.every((h) => !!h && typeof (h as { host: unknown }).host === "string" && /^[0-9.]{7,15}$/.test((h as { host: string }).host) && Number.isInteger((h as { port: unknown }).port));
  if (!ok) throw new Error("that invite is damaged");
  return i as unknown as Invite;
}

export function createInvite(me: { identity: Identity; alias: string }, opts: { ttlMs?: number; hints?: Invite["hints"]; now?: number } = {}): Invite {
  return {
    v: 1,
    id: b64u(crypto.randomBytes(16)),
    alias: me.alias,
    fp: me.identity.fingerprint,
    secret: crypto.randomBytes(32).toString("base64"),
    exp: (opts.now ?? Date.now()) + (opts.ttlMs ?? INVITE_TTL_MS),
    hints: opts.hints ?? [],
  };
}

// --- frames -------------------------------------------------------------------

interface PairHello {
  t: "pair-hello";
  v: 1;
  id?: string;
  alias: string;
  publicKey: string;
  nonce: string;
}
interface PairAuth {
  t: "pair-auth";
  proof: string;
  sig: HybridSignature;
}
const isHello = (x: unknown): x is PairHello => {
  const h = x as Record<string, unknown>;
  return !!h && h.t === "pair-hello" && h.v === 1 && typeof h.alias === "string" && typeof h.publicKey === "string" && h.publicKey.length < 20_000 && typeof h.nonce === "string" && h.nonce.length < 100 && (h.id === undefined || typeof h.id === "string");
};
const isAuth = (x: unknown): x is PairAuth => {
  const a = x as Record<string, unknown>;
  return !!a && a.t === "pair-auth" && typeof a.proof === "string" && !!a.sig && typeof (a.sig as HybridSignature).mldsa === "string" && typeof (a.sig as HybridSignature).ed25519 === "string";
};
const isConfirm = (x: unknown): x is { t: "pair-confirm"; ok: boolean } => {
  const c = x as Record<string, unknown>;
  return !!c && c.t === "pair-confirm" && typeof c.ok === "boolean";
};

type Side = { alias: string; fp: string; nonce: string };

function transcript(id: string, exporter: Buffer, accepter: Side, inviter: Side): Buffer {
  return Buffer.from(canonicalJson({ ctx: "pair", id, ekm: exporter.toString("base64"), accepter, inviter }), "utf8");
}

function proofOf(secret: string, role: "accepter" | "inviter", t: Buffer): string {
  return crypto.createHmac("sha384", Buffer.from(secret, "base64")).update(`agent-bridge pair proof\0${role}\0`).update(t).digest("base64");
}

/** The ten digit code both owners compare, as `12345-67890`. */
export function sasOf(t: Buffer): string {
  const h = crypto.createHash("sha384").update("agent-bridge pair sas\0").update(t).digest();
  const n = h.readBigUInt64BE(0) % 10_000_000_000n;
  const d = n.toString().padStart(10, "0");
  return `${d.slice(0, 5)}-${d.slice(5)}`;
}

function pairingSecretOf(inviteSecret: string, exporter: Buffer): string {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(inviteSecret, "base64"), exporter, "agent-bridge pairing secret v1", 32)).toString("base64");
}

export interface PairingContext {
  ws: string;
  identity: Identity;
  alias: string;
  /** Show the SAS and the other side's alias; resolve true only when the owner says they match. */
  confirm: (sas: string, other: { alias: string; fingerprint: string }) => Promise<boolean>;
  caps?: string[];
}

function newPeer(other: { alias: string; publicKey: string }, inviteSecret: string, exporter: Buffer, caps: string[] | undefined): MeshPeer {
  return {
    alias: other.alias,
    fingerprint: fingerprintOf(other.publicKey),
    publicKey: other.publicKey,
    pairingSecret: pairingSecretOf(inviteSecret, exporter),
    caps: caps ?? [...DEFAULT_CAPS],
    pairedAt: new Date().toISOString(),
  };
}

function addPeer(ws: string, peer: MeshPeer): void {
  updateConfig(ws, (cfg) => ({ ...cfg, peers: [...cfg.peers, peer] }));
}

/** Refuse early, before anyone is asked to compare codes, when the new peer cannot be stored. */
function precheck(ws: string, ownAlias: string, other: { alias: string; publicKey: string }): void {
  if (!ALIAS_RE.test(other.alias)) throw new Error("peer alias is not valid");
  if (other.alias === ownAlias) throw new Error(`the other workspace is also called "${ownAlias}"; one of you must change alias (mesh init --alias) before pairing`);
  const cfg = loadConfig(ws);
  if (!cfg) throw new Error("no mesh config");
  const fp = fingerprintOf(other.publicKey);
  if (cfg.peers.some((p) => p.alias === other.alias)) throw new Error(`a peer called "${other.alias}" is already paired; revoke it first`);
  if (cfg.peers.some((p) => p.fingerprint === fp)) throw new Error("that workspace is already paired under another alias");
}

/** One live invite on the inviting side: one use, an expiry, and a failure budget. */
export class InviteSession {
  failed = 0;
  done = false;
  constructor(public readonly invite: Invite, private readonly ctx: PairingContext, private readonly now: () => number = Date.now) {}

  get dead(): boolean {
    return this.done || this.failed >= MAX_FAILED_ATTEMPTS || this.now() > this.invite.exp;
  }

  /** Run the inviter side over a freshly opened channel. Resolves with the new peer or throws. */
  async run(ch: SecureChannel): Promise<MeshPeer> {
    if (this.dead) {
      ch.conn.close();
      throw new Error("invite is no longer valid");
    }
    try {
      const peer = await inviterSide(ch, this.ctx, this.invite);
      this.done = true;
      return peer;
    } catch (e) {
      this.failed++;
      ch.conn.close();
      throw e;
    }
  }
}

async function inviterSide(ch: SecureChannel, ctx: PairingContext, invite: Invite): Promise<MeshPeer> {
  const conn: FrameConn = ch.conn;
  const hello = await conn.read(STEP_TIMEOUT_MS);
  if (!isHello(hello) || typeof hello.id !== "string" || !safeEqual(hello.id, invite.id)) throw new Error("not this invite"); // closed silently
  const other = { alias: hello.alias, publicKey: hello.publicKey };
  parsePublicKey(other.publicKey);
  precheck(ctx.ws, ctx.alias, other);
  const myNonce = crypto.randomBytes(32).toString("base64");
  conn.send({ t: "pair-hello", v: 1, alias: ctx.alias, publicKey: ctx.identity.publicKey, nonce: myNonce } satisfies PairHello);

  const t = transcript(invite.id, ch.exporter, { alias: other.alias, fp: fingerprintOf(other.publicKey), nonce: hello.nonce }, { alias: ctx.alias, fp: ctx.identity.fingerprint, nonce: myNonce });
  const auth = await conn.read(STEP_TIMEOUT_MS);
  if (!isAuth(auth)) throw new Error("bad pair-auth");
  if (!safeEqual(auth.proof, proofOf(invite.secret, "accepter", t))) throw new Error("the accepter does not hold the invite secret");
  if (!verifyHybrid(other.publicKey, "pair-accepter", t, auth.sig)) throw new Error("the accepter's key signature did not verify");
  conn.send({ t: "pair-auth", proof: proofOf(invite.secret, "inviter", t), sig: ctx.identity.sign("pair-inviter", t) } satisfies PairAuth);

  const ok = await ctx.confirm(sasOf(t), { alias: other.alias, fingerprint: fingerprintOf(other.publicKey) });
  conn.send({ t: "pair-confirm", ok });
  const theirs = await conn.read(CONFIRM_TIMEOUT_MS);
  if (!ok || !isConfirm(theirs) || !theirs.ok) throw new Error("pairing was not confirmed by both owners");
  const peer = newPeer(other, invite.secret, ch.exporter, ctx.caps);
  addPeer(ctx.ws, peer);
  conn.send({ t: "pair-done" });
  return peer;
}

/** Run the accepter side over a freshly opened channel (this side dialled). */
export async function acceptInvite(ch: SecureChannel, ctx: PairingContext, invite: Invite, now = Date.now()): Promise<MeshPeer> {
  try {
    return await accepterSide(ch, ctx, invite, now);
  } catch (e) {
    ch.conn.close(); // tell the inviter now rather than leave it waiting out its timeout
    throw e;
  }
}

async function accepterSide(ch: SecureChannel, ctx: PairingContext, invite: Invite, now: number): Promise<MeshPeer> {
  const conn = ch.conn;
  if (now > invite.exp) throw new Error("that invite has expired");
  if (invite.alias === ctx.alias) throw new Error(`the inviting workspace is also called "${ctx.alias}"; one of you must change alias (mesh init --alias) before pairing`);
  const myNonce = crypto.randomBytes(32).toString("base64");
  conn.send({ t: "pair-hello", v: 1, id: invite.id, alias: ctx.alias, publicKey: ctx.identity.publicKey, nonce: myNonce } satisfies PairHello);
  const hello = await conn.read(STEP_TIMEOUT_MS);
  if (!isHello(hello)) throw new Error("bad pair-hello");
  if (!safeEqual(fingerprintOf(hello.publicKey), invite.fp) || hello.alias !== invite.alias) throw new Error("the workspace that answered is not the one that made this invite");
  parsePublicKey(hello.publicKey);
  const other = { alias: hello.alias, publicKey: hello.publicKey };
  precheck(ctx.ws, ctx.alias, other);

  const t = transcript(invite.id, ch.exporter, { alias: ctx.alias, fp: ctx.identity.fingerprint, nonce: myNonce }, { alias: other.alias, fp: fingerprintOf(other.publicKey), nonce: hello.nonce });
  conn.send({ t: "pair-auth", proof: proofOf(invite.secret, "accepter", t), sig: ctx.identity.sign("pair-accepter", t) } satisfies PairAuth);
  const auth = await conn.read(STEP_TIMEOUT_MS);
  if (!isAuth(auth)) throw new Error("bad pair-auth");
  if (!safeEqual(auth.proof, proofOf(invite.secret, "inviter", t))) throw new Error("the inviter does not hold the invite secret");
  if (!verifyHybrid(other.publicKey, "pair-inviter", t, auth.sig)) throw new Error("the inviter's key signature did not verify");

  const ok = await ctx.confirm(sasOf(t), { alias: other.alias, fingerprint: fingerprintOf(other.publicKey) });
  conn.send({ t: "pair-confirm", ok });
  const theirs = await conn.read(CONFIRM_TIMEOUT_MS);
  if (!ok || !isConfirm(theirs) || !theirs.ok) throw new Error("pairing was not confirmed by both owners");
  const done = await conn.read(STEP_TIMEOUT_MS);
  if ((done as { t?: unknown })?.t !== "pair-done") throw new Error("the inviter did not finish pairing");
  const peer = newPeer(other, invite.secret, ch.exporter, ctx.caps);
  addPeer(ctx.ws, peer);
  return peer;
}
