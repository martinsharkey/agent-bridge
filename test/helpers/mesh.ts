// Shared helpers for the mesh tests: a workspace, a paired two-workspace rig and
// a loopback TCP channel. Not a test file (no .test suffix).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { mkdtemp } from "./temp-dir.js";
import { initMesh } from "../../server/src/mesh/admin.js";
import { authenticate, openChannel, type AuthedSession, type SecureChannel } from "../../server/src/mesh/channel.js";
import { Link, type LinkOptions } from "../../server/src/mesh/protocol.js";
import { loadConfig, saveConfig, type MeshConfig, type MeshPeer } from "../../server/src/mesh/config.js";
import { loadIdentity, type Identity } from "../../server/src/mesh/identity.js";

export function workspace(prefix = "ab-mesh-"): string {
  const w = mkdtemp(prefix);
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return w;
}

export interface Node {
  ws: string;
  alias: string;
  identity: Identity;
}

export function node(alias: string): Node {
  const ws = workspace(`ab-mesh-${alias}-`);
  const { identity } = initMesh(ws, alias);
  return { ws, alias, identity };
}

/** Pair two nodes directly in their configs (the pairing protocol has its own tests). */
export function pairDirectly(a: Node, b: Node, capsAtoB: string[] = ["*"], capsBtoA: string[] = ["*"]): void {
  const secret = crypto.randomBytes(32).toString("base64");
  const mk = (other: Node, caps: string[]): MeshPeer => ({
    alias: other.alias,
    fingerprint: other.identity.fingerprint,
    publicKey: other.identity.publicKey,
    pairingSecret: secret,
    caps,
    pairedAt: new Date().toISOString(),
  });
  const upd = (n: Node, peer: MeshPeer, extra: Partial<MeshConfig> = {}) => {
    const cfg = loadConfig(n.ws)!;
    saveConfig(n.ws, { ...cfg, enabled: true, ...extra, peers: [...cfg.peers, peer] });
  };
  // `caps` on a peer entry is what THAT peer may ask THIS workspace to do.
  upd(a, mk(b, capsBtoA));
  upd(b, mk(a, capsAtoB));
}

export function reloadIdentity(n: Node): Identity {
  return loadIdentity(n.ws);
}

const servers: net.Server[] = [];
const channels: SecureChannel[] = [];
export function closeServers(): void {
  for (const c of channels) c.conn.close();
  for (const s of servers) s.close();
}

/** Two channels over a loopback TCP connection: [initiator, responder]. */
export async function channelPair(): Promise<[SecureChannel, SecureChannel]> {
  const srv = net.createServer();
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  const incoming = new Promise<net.Socket>((r) => srv.once("connection", r));
  const client = net.connect(port, "127.0.0.1");
  const server = await incoming;
  const [c, s] = await Promise.all([openChannel(client, true), openChannel(server, false)]);
  srv.close();
  channels.push(c, s);
  return [c, s];
}

/** Both sides authenticated over a loopback channel: [a's session with b, b's session with a]. */
export async function sessionPair(a: Node, b: Node): Promise<[AuthedSession, AuthedSession]> {
  const [ca, cb] = await channelPair();
  const cfgA = loadConfig(a.ws)!;
  const cfgB = loadConfig(b.ws)!;
  const lookup = (cfg: MeshConfig) => (fp: string) => cfg.peers.find((p) => p.fingerprint === fp);
  const expectedB = cfgA.peers.find((p) => p.alias === b.alias);
  return Promise.all([
    authenticate(ca, { identity: a.identity, alias: a.alias }, lookup(cfgA), expectedB),
    authenticate(cb, { identity: b.identity, alias: b.alias }, lookup(cfgB)),
  ]);
}

export type LinkHooks = Pick<LinkOptions, "allow" | "handle" | "log" | "now" | "maxInFlight" | "ratePerSec">;

/** Two live Links over loopback: [a's link to b, b's link to a]. */
export async function linkPair(a: Node, b: Node, hooksA: Partial<LinkHooks> = {}, hooksB: Partial<LinkHooks> = {}): Promise<[Link, Link]> {
  const [sa, sb] = await sessionPair(a, b);
  const base: LinkHooks = { allow: () => true, handle: async () => null };
  return [
    new Link({ session: sa, identity: a.identity, ...base, ...hooksA }),
    new Link({ session: sb, identity: b.identity, ...base, ...hooksB }),
  ];
}

export async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

export async function waitFor<T>(fn: () => T | undefined | false, ms = 8000, what = "condition"): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
