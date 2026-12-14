/**
 * server/src/mesh/identity.ts
 *
 * A workspace's mesh identity: a HYBRID signing key, ML-DSA-65 (NIST FIPS 204)
 * plus Ed25519. A signature is valid only when BOTH verify, so forging an
 * identity needs breaking the post-quantum scheme as well as the classical
 * one. All primitives come from node:crypto (OpenSSL 3.5); nothing here
 * implements cryptography, it only frames what the platform signs and verifies.
 *
 * Needs Node 24.7 or newer. Below that, `assertPostQuantum` throws and the mesh
 * refuses to start: there is no weaker fallback.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as tls from "node:tls";
import { meshDir, writePrivate } from "./config.js";

/** The one TLS key exchange group the mesh accepts: hybrid X25519 + ML-KEM-768 (FIPS 203). */
export const TLS_GROUP = "X25519MLKEM768";
/** The one TLS 1.3 cipher suite the mesh accepts. */
export const TLS_CIPHER = "TLS_AES_256_GCM_SHA384";

const DOMAIN = "agent-bridge-mesh/v1";

export interface HybridSignature {
  mldsa: string; // base64
  ed25519: string; // base64
}

/** The public half: what a peer is pinned by. */
export interface PublicBundle {
  v: 1;
  mldsa: string; // base64 SPKI DER
  ed25519: string; // base64 SPKI DER
}

export interface Identity {
  publicBundle: PublicBundle;
  /** base64 of the canonical JSON bytes of publicBundle: the form stored in peers and invites. */
  publicKey: string;
  /** SHA-384 hex of those bytes. */
  fingerprint: string;
  sign(context: string, data: Buffer): HybridSignature;
}

interface StoredIdentity {
  v: 1;
  createdAt: string;
  mldsa: { publicKey: string; privateKey: string };
  ed25519: { publicKey: string; privateKey: string };
}

/**
 * Throws unless this Node can do everything the mesh needs: ML-DSA-65 and the
 * hybrid TLS group. Called before an identity is made or a channel opened.
 */
export function assertPostQuantum(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 7)) {
    throw new Error(`the agent mesh needs Node 24.7 or newer (this is ${process.version}): post-quantum ML-DSA and ML-KEM are not available, and the mesh never falls back to weaker cryptography`);
  }
  try {
    generateKeyPairAny("ml-dsa-65");
  } catch {
    throw new Error("this Node cannot create ML-DSA-65 keys; the agent mesh needs OpenSSL 3.5 or newer");
  }
  try {
    tls.createSecureContext({ minVersion: "TLSv1.3", ecdhCurve: TLS_GROUP });
  } catch {
    throw new Error(`this Node cannot offer the ${TLS_GROUP} TLS group; the agent mesh needs OpenSSL 3.5 or newer`);
  }
}

// @types/node 22 predates ML-DSA (Node 24.7); the runtime check in assertPostQuantum guards every use.
function generateKeyPairAny(type: string): crypto.KeyPairKeyObjectResult {
  return (crypto.generateKeyPairSync as unknown as (t: string) => crypto.KeyPairKeyObjectResult)(type);
}

/** Deepest nesting canonicalJson accepts. Real frames are a few levels deep; a deeper value is an attack on the stack. */
export const MAX_JSON_DEPTH = 64;

function canonicalJson(v: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new RangeError(`value is nested more than ${MAX_JSON_DEPTH} levels deep`);
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x, depth + 1)).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k], depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
export { canonicalJson };

export function bundleBytes(b: PublicBundle): Buffer {
  return Buffer.from(canonicalJson({ v: b.v, mldsa: b.mldsa, ed25519: b.ed25519 }), "utf8");
}
export function fingerprintOf(publicKey: string): string {
  return crypto.createHash("sha384").update(Buffer.from(publicKey, "base64")).digest("hex");
}

/** Parse and validate a base64 public bundle. Throws on anything malformed. */
export function parsePublicKey(publicKey: string): PublicBundle {
  let obj: unknown;
  try {
    obj = JSON.parse(Buffer.from(publicKey, "base64").toString("utf8"));
  } catch {
    throw new Error("public key is not a valid bundle");
  }
  const o = obj as Record<string, unknown>;
  if (!o || o.v !== 1 || typeof o.mldsa !== "string" || typeof o.ed25519 !== "string") throw new Error("public key bundle has the wrong shape");
  const bundle: PublicBundle = { v: 1, mldsa: o.mldsa, ed25519: o.ed25519 };
  // The bundle must be exactly its canonical encoding, so one key has one fingerprint.
  if (!bundleBytes(bundle).equals(Buffer.from(publicKey, "base64"))) throw new Error("public key bundle is not canonical");
  loadPublic(bundle, "ml-dsa-65");
  loadPublic(bundle, "ed25519");
  return bundle;
}

function loadPublic(b: PublicBundle, kind: "ml-dsa-65" | "ed25519"): crypto.KeyObject {
  const der = Buffer.from(kind === "ml-dsa-65" ? b.mldsa : b.ed25519, "base64");
  const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== kind) throw new Error(`public key bundle: expected ${kind}`);
  return key;
}

function message(context: string, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${DOMAIN}\0${context}\0`, "utf8"), data]);
}

function fromStored(s: StoredIdentity): Identity {
  const publicBundle: PublicBundle = { v: 1, mldsa: s.mldsa.publicKey, ed25519: s.ed25519.publicKey };
  const publicKey = bundleBytes(publicBundle).toString("base64");
  const mldsaPriv = crypto.createPrivateKey({ key: Buffer.from(s.mldsa.privateKey, "base64"), format: "der", type: "pkcs8" });
  const edPriv = crypto.createPrivateKey({ key: Buffer.from(s.ed25519.privateKey, "base64"), format: "der", type: "pkcs8" });
  return {
    publicBundle,
    publicKey,
    fingerprint: fingerprintOf(publicKey),
    sign(context, data) {
      const m = message(context, data);
      return {
        mldsa: crypto.sign(null, m, mldsaPriv).toString("base64"),
        ed25519: crypto.sign(null, m, edPriv).toString("base64"),
      };
    },
  };
}

/** True only when BOTH signatures verify over this context and data. Never throws. */
export function verifyHybrid(publicKey: string, context: string, data: Buffer, sig: HybridSignature): boolean {
  try {
    if (typeof sig?.mldsa !== "string" || typeof sig?.ed25519 !== "string") return false;
    const bundle = parsePublicKey(publicKey);
    const m = message(context, data);
    const a = crypto.verify(null, m, loadPublic(bundle, "ml-dsa-65"), Buffer.from(sig.mldsa, "base64"));
    const b = crypto.verify(null, m, loadPublic(bundle, "ed25519"), Buffer.from(sig.ed25519, "base64"));
    return a && b;
  } catch {
    return false;
  }
}

export function identityFile(ws: string): string {
  return path.join(meshDir(ws), "identity.json");
}

export function identityExists(ws: string): boolean {
  return fs.existsSync(identityFile(ws));
}

/** Create this workspace's identity. Refuses to overwrite an existing one. */
export function createIdentity(ws: string): Identity {
  assertPostQuantum();
  if (identityExists(ws)) throw new Error("this workspace already has a mesh identity; delete .agent-bridge/mesh/identity.json only if you mean to re-pair every peer");
  const ml = generateKeyPairAny("ml-dsa-65");
  const ed = crypto.generateKeyPairSync("ed25519");
  const stored: StoredIdentity = {
    v: 1,
    createdAt: new Date().toISOString(),
    mldsa: {
      publicKey: ml.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      privateKey: ml.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    },
    ed25519: {
      publicKey: ed.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      privateKey: ed.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    },
  };
  writePrivate(identityFile(ws), JSON.stringify(stored));
  return fromStored(stored);
}

/** Load this workspace's identity. Refuses a key file other users can read. */
export function loadIdentity(ws: string): Identity {
  assertPostQuantum();
  const file = identityFile(ws);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error("this workspace has no mesh identity yet: run `agent-bridge mesh init`");
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    throw new Error(`${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); run chmod 600 on it`);
  }
  let stored: StoredIdentity;
  try {
    stored = JSON.parse(fs.readFileSync(file, "utf8")) as StoredIdentity;
  } catch {
    throw new Error("the mesh identity file is unreadable");
  }
  if (stored?.v !== 1 || !stored.mldsa || !stored.ed25519) throw new Error("the mesh identity file has the wrong shape");
  return fromStored(stored);
}

/** Constant-time equality for secrets and fingerprints. */
export function safeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
