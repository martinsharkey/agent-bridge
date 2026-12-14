/**
 * server/src/mesh/cert.ts
 *
 * A throwaway self-signed X.509 certificate for the TLS layer. TLS needs a
 * certificate, but the mesh NEVER trusts it: peers are authenticated by the
 * hybrid ML-DSA-65 + Ed25519 `hello` signed over the TLS exporter value. So this
 * certificate carries no trust and is made fresh for each process.
 *
 * Node has no certificate-generation API, so this assembles the small DER
 * structure by hand (an encoding, not cryptography: the signature is made by
 * node:crypto). It is checked in tests by parsing with crypto.X509Certificate
 * and completing a real TLS 1.3 handshake.
 */
import * as crypto from "node:crypto";

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
}
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const set = (...p: Buffer[]) => tlv(0x31, ...p);
const oid = (bytes: number[]) => tlv(0x06, Buffer.from(bytes));
function utcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, "ascii"));
}

const OID_ED25519 = [0x2b, 0x65, 0x70];
const OID_CN = [0x55, 0x04, 0x03];

export interface TlsCredentials {
  key: string; // PEM, PKCS#8
  cert: string; // PEM
}

/** A fresh Ed25519 self-signed certificate valid from one minute ago for 30 days. */
export function makeThrowawayCredentials(now: Date = new Date()): TlsCredentials {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f; // positive INTEGER
  if (serial[0] === 0) serial[0] = 1;
  const alg = seq(oid(OID_ED25519));
  const name = seq(set(seq(oid(OID_CN), tlv(0x0c, Buffer.from("agent-bridge-mesh", "utf8")))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // version v3
    tlv(0x02, serial),
    alg,
    name,
    seq(utcTime(new Date(now.getTime() - 60_000)), utcTime(new Date(now.getTime() + 30 * 86_400_000))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const sig = crypto.sign(null, tbs, privateKey);
  const der = seq(tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = der.toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}
