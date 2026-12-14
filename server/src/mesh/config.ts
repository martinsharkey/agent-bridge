/**
 * server/src/mesh/config.ts
 *
 * The mesh's own configuration: `<workspace>/.agent-bridge/mesh/config.json`.
 * It lives apart from policy.json on purpose: policy.json has a closed key list
 * the extension also merges and validates, and the mesh must not change that.
 * Proxy seat names (a remote seat's local name) are ordinary valid seat names,
 * so `lead` and `interruptibleBy` in policy.json can already name them.
 *
 * Off by default: no file, or `enabled: false`, means the bridge behaves exactly
 * as it did before the mesh existed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { bridgeRoot, heartbeat } from "../mailbox.js";
import { withLock } from "../chain.js";
import { MeshError } from "./errors.js";

export const CONFIG_VERSION = 1;
/** A workspace's name on the mesh and the prefix of its remote seats' local names. */
export const ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,11}$/;
const SEAT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** SHA-384 as hex. */
const FINGERPRINT_RE = /^[0-9a-f]{96}$/;

/** Everything a paired peer may ask this workspace to do. "*" grants all of them. */
// The mesh operations a peer may be granted. Written as one string so this is plainly a
// separate list from the bridge's MCP tool list (hosts.ts BRIDGE_TOOLS), not a copy of it.
const OPS_TEXT = "message list_agents status transcript queue queue_drop queue_reorder interrupt decide reload update_check" as const;
// message = send, ask, reply to seats here and cancel its own requests.
type SplitOps<S extends string> = S extends `${infer H} ${infer T}` ? H | SplitOps<T> : S;
export type Op = SplitOps<typeof OPS_TEXT>;
export const OPS: readonly Op[] = OPS_TEXT.split(" ") as Op[];

export interface MeshPeer {
  /** The peer workspace's alias; remote seat `zoo` is local seat `<alias>-zoo`. */
  alias: string;
  /** SHA-384 (hex) of the peer's hybrid public key bundle. The pin. */
  fingerprint: string;
  /** The peer's hybrid public key bundle, base64. */
  publicKey: string;
  /** Random 256-bit secret shared at pairing; derives the WAN discovery topic. Base64. */
  pairingSecret: string;
  /** What the peer may ask this workspace to do. Default deny. */
  caps: string[];
  /** Optional explicit local names for remote seats whose `<alias>-<seat>` would exceed 32 characters. */
  seats?: Record<string, string>;
  /** Forward this workspace's broadcasts to the peer. Default false. */
  forwardBroadcasts?: boolean;
  /** Last LAN address that worked, a hint only. */
  lan?: { host: string; port: number };
  pairedAt: string;
}

export interface MeshConfig {
  v: typeof CONFIG_VERSION;
  enabled: boolean;
  /** This workspace's name on the mesh. */
  alias: string;
  lan: { enabled: boolean; scan: boolean; subnets: string[]; port: number };
  wan: { enabled: boolean; bootstrap: string[] };
  peers: MeshPeer[];
}

export function meshDir(ws: string): string {
  return path.join(bridgeRoot(ws), "mesh");
}
export function configFile(ws: string): string {
  return path.join(meshDir(ws), "config.json");
}

export const DEFAULT_LAN_PORT = 47821;

export function defaultConfig(alias: string): MeshConfig {
  return {
    v: CONFIG_VERSION,
    enabled: false,
    alias,
    lan: { enabled: true, scan: false, subnets: [], port: DEFAULT_LAN_PORT },
    wan: { enabled: true, bootstrap: [] },
    peers: [],
  };
}

/** Atomic write with an owner-only mode (the files hold pairing secrets). */
export function writePrivate(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function isPrivateV4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** A host a LAN dial may target: RFC1918, or loopback (two workspaces on one machine). */
export function isLanHost(host: string): boolean {
  return isPrivateV4(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** A subnet entry is `a.b.c.d/len` inside RFC1918 space with a prefix length of at least 22 (at most 1022 hosts). */
export function parseSubnet(entry: string): { base: number; len: number } {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(entry);
  if (!m || !isPrivateV4(m[1])) throw new Error(`mesh.lan.subnets entry "${entry}" must be an RFC1918 address range like 192.168.1.0/24`);
  const len = Number(m[2]);
  if (len < 22 || len > 30) throw new Error(`mesh.lan.subnets entry "${entry}": the prefix length must be from 22 to 30 (a scan covers at most 1022 hosts)`);
  const octets = m[1].split(".").map(Number);
  if (octets.some((o) => o > 255)) throw new Error(`mesh.lan.subnets entry "${entry}" is not a valid address`);
  const addr = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const mask = (0xffffffff << (32 - len)) >>> 0;
  return { base: (addr & mask) >>> 0, len };
}

/** Validate a parsed config. Throws with a message naming the field. */
export function validateConfig(raw: unknown): MeshConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("mesh config must be a JSON object");
  const c = raw as Record<string, unknown>;
  const known = ["v", "enabled", "alias", "lan", "wan", "peers"];
  for (const k of Object.keys(c)) if (!known.includes(k)) throw new Error(`${k} is not a known mesh config key (expected ${known.join(", ")})`);
  if (c.v !== CONFIG_VERSION) throw new Error(`mesh config v must be ${CONFIG_VERSION}`);
  if (typeof c.enabled !== "boolean") throw new Error("mesh config enabled must be true or false");
  if (typeof c.alias !== "string" || !ALIAS_RE.test(c.alias)) throw new Error(`mesh config alias must be lowercase letters, digits and dashes, 1 to 12 characters: "${String(c.alias)}"`);

  const lan = (c.lan ?? {}) as Record<string, unknown>;
  if (typeof lan !== "object" || Array.isArray(lan)) throw new Error("mesh.lan must be an object");
  for (const k of Object.keys(lan)) if (!["enabled", "scan", "subnets", "port"].includes(k)) throw new Error(`mesh.lan.${k} is not known (expected enabled, scan, subnets or port)`);
  const port = lan.port ?? DEFAULT_LAN_PORT;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("mesh.lan.port must be a whole number from 1024 to 65535");
  const subnets = lan.subnets ?? [];
  if (!Array.isArray(subnets) || subnets.length > 8 || subnets.some((s) => typeof s !== "string")) throw new Error("mesh.lan.subnets must be a list of at most 8 subnets");
  for (const s of subnets as string[]) parseSubnet(s);
  if (lan.enabled !== undefined && typeof lan.enabled !== "boolean") throw new Error("mesh.lan.enabled must be true or false");
  if (lan.scan !== undefined && typeof lan.scan !== "boolean") throw new Error("mesh.lan.scan must be true or false");

  const wan = (c.wan ?? {}) as Record<string, unknown>;
  if (typeof wan !== "object" || Array.isArray(wan)) throw new Error("mesh.wan must be an object");
  for (const k of Object.keys(wan)) if (!["enabled", "bootstrap"].includes(k)) throw new Error(`mesh.wan.${k} is not known (expected enabled or bootstrap)`);
  const bootstrap = wan.bootstrap ?? [];
  if (!Array.isArray(bootstrap) || bootstrap.length > 16 || bootstrap.some((b) => typeof b !== "string" || !/^[A-Za-z0-9.-]+:\d{1,5}$/.test(b))) {
    throw new Error("mesh.wan.bootstrap must be a list of host:port strings");
  }
  if (wan.enabled !== undefined && typeof wan.enabled !== "boolean") throw new Error("mesh.wan.enabled must be true or false");

  if (!Array.isArray(c.peers ?? [])) throw new Error("mesh.peers must be a list");
  const peers: MeshPeer[] = [];
  const aliases = new Set<string>();
  const fps = new Set<string>();
  for (const p of (c.peers ?? []) as unknown[]) {
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("each mesh peer must be an object");
    const e = p as Record<string, unknown>;
    const pk = ["alias", "fingerprint", "publicKey", "pairingSecret", "caps", "seats", "forwardBroadcasts", "lan", "pairedAt"];
    for (const k of Object.keys(e)) if (!pk.includes(k)) throw new Error(`mesh peer key ${k} is not known`);
    if (typeof e.alias !== "string" || !ALIAS_RE.test(e.alias)) throw new Error(`mesh peer alias "${String(e.alias)}" is not valid (lowercase letters, digits, dashes, 1 to 12)`);
    if (e.alias === c.alias) throw new Error(`mesh peer alias "${e.alias}" is this workspace's own alias`);
    if (aliases.has(e.alias)) throw new Error(`duplicate mesh peer alias "${e.alias}"`);
    if (typeof e.fingerprint !== "string" || !FINGERPRINT_RE.test(e.fingerprint)) throw new Error(`mesh peer ${e.alias}: fingerprint must be a 96 character hex SHA-384`);
    if (fps.has(e.fingerprint)) throw new Error(`mesh peer ${e.alias}: that fingerprint is already paired under another alias`);
    if (typeof e.publicKey !== "string" || e.publicKey.length < 100 || e.publicKey.length > 20_000) throw new Error(`mesh peer ${e.alias}: publicKey is missing or not plausible`);
    if (typeof e.pairingSecret !== "string" || Buffer.from(e.pairingSecret, "base64").length !== 32) throw new Error(`mesh peer ${e.alias}: pairingSecret must be 32 random bytes, base64`);
    const caps = e.caps ?? [];
    if (!Array.isArray(caps) || caps.some((x) => typeof x !== "string" || (x !== "*" && !(OPS as readonly string[]).includes(x)))) {
      throw new Error(`mesh peer ${e.alias}: caps must be a list drawn from * ${OPS.join(" ")}`);
    }
    let seats: Record<string, string> | undefined;
    if (e.seats !== undefined) {
      if (typeof e.seats !== "object" || e.seats === null || Array.isArray(e.seats)) throw new Error(`mesh peer ${e.alias}: seats must be an object of remote seat -> local name`);
      seats = {};
      for (const [remote, local] of Object.entries(e.seats as Record<string, unknown>)) {
        if (!SEAT_RE.test(remote) || typeof local !== "string" || !SEAT_RE.test(local)) throw new Error(`mesh peer ${e.alias}: seats["${remote}"] must map to a valid seat name`);
        seats[remote] = local;
      }
    }
    if (e.forwardBroadcasts !== undefined && typeof e.forwardBroadcasts !== "boolean") throw new Error(`mesh peer ${e.alias}: forwardBroadcasts must be true or false`);
    let lanHint: MeshPeer["lan"];
    if (e.lan !== undefined) {
      const l = e.lan as Record<string, unknown>;
      if (!l || typeof l.host !== "string" || !isLanHost(l.host) || typeof l.port !== "number") throw new Error(`mesh peer ${e.alias}: lan must be { host: a private or loopback IPv4 address, port }`);
      lanHint = { host: l.host, port: l.port };
    }
    if (typeof e.pairedAt !== "string") throw new Error(`mesh peer ${e.alias}: pairedAt is required`);
    aliases.add(e.alias);
    fps.add(e.fingerprint);
    peers.push({
      alias: e.alias,
      fingerprint: e.fingerprint,
      publicKey: e.publicKey,
      pairingSecret: e.pairingSecret,
      caps: caps as string[],
      ...(seats ? { seats } : {}),
      ...(e.forwardBroadcasts !== undefined ? { forwardBroadcasts: e.forwardBroadcasts as boolean } : {}),
      ...(lanHint ? { lan: lanHint } : {}),
      pairedAt: e.pairedAt,
    });
  }
  // No alias may be `<another alias>-...`: `a-b-zoo` must not be ambiguous between peer a and peer a-b.
  for (const x of aliases) for (const y of aliases) if (x !== y && x.startsWith(`${y}-`)) throw new Error(`mesh peer alias "${x}" starts with "${y}-": remote seat names would be ambiguous`);
  for (const x of aliases) if (typeof c.alias === "string" && (x.startsWith(`${c.alias}-`) || c.alias.startsWith(`${x}-`))) throw new Error(`mesh peer alias "${x}" overlaps this workspace's alias "${c.alias}"`);

  // A local name may belong to only one peer's seat: no two explicit mappings share a name, and no
  // mapping sits inside another peer's `<alias>-` namespace.
  const owners = new Map<string, string>();
  for (const peer of peers) {
    for (const [remote, local] of Object.entries(peer.seats ?? {})) {
      const other = owners.get(local);
      if (other) throw new Error(`mesh peer ${peer.alias}: seats["${remote}"] maps to "${local}", which peer ${other} already uses`);
      owners.set(local, peer.alias);
      const ns = peers.find((q) => q.alias !== peer.alias && local.startsWith(`${q.alias}-`));
      if (ns) throw new Error(`mesh peer ${peer.alias}: seats["${remote}"] maps to "${local}", inside the namespace of peer ${ns.alias}`);
    }
  }

  return {
    v: CONFIG_VERSION,
    enabled: c.enabled,
    alias: c.alias,
    lan: { enabled: (lan.enabled as boolean | undefined) ?? true, scan: (lan.scan as boolean | undefined) ?? false, subnets: subnets as string[], port },
    wan: { enabled: (wan.enabled as boolean | undefined) ?? true, bootstrap: bootstrap as string[] },
    peers,
  };
}

/** Read this workspace's mesh config. Null when none exists. A present but invalid file throws. */
export function loadConfig(ws: string): MeshConfig | null {
  let text: string;
  try {
    text = fs.readFileSync(configFile(ws), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`mesh config.json could not be parsed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return validateConfig(parsed);
}

export function saveConfig(ws: string, config: MeshConfig): void {
  validateConfig(config);
  writePrivate(configFile(ws), JSON.stringify(config, null, 2));
}

export function hasCap(peer: MeshPeer, op: Op): boolean {
  return peer.caps.includes("*") || peer.caps.includes(op);
}

/**
 * The names of this workspace's own seats: every seat record whose host is not a mesh proxy. A
 * remote seat must never take one of these names, or its calls would carry that seat's authority.
 * A name that only the policy mentions (for example a lead of "alpha-zoo" the owner set on purpose
 * to make a remote seat the lead) has no seat record, so it is not a local seat and stays usable.
 */
export function realLocalSeats(ws: string): Set<string> {
  const out = new Set<string>();
  try {
    const dir = path.join(bridgeRoot(ws), "agents");
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json") || f.endsWith(".acked.json")) continue;
      try {
        const a = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { name?: unknown; host?: unknown };
        if (typeof a.name === "string" && !(typeof a.host === "string" && a.host.startsWith("mesh:"))) out.add(a.name);
      } catch {
        /* a stray file is not a seat */
      }
    }
  } catch {
    /* no agents folder yet: no seats */
  }
  return out;
}

/**
 * The local seat name for one of a peer's seats, or null when that name is not a valid seat name,
 * is reserved, or (when `ws` is given) is already one of this workspace's own seats.
 */
export function proxyName(peer: MeshPeer, remoteSeat: string, bridgeSeat: string, ws?: string, cfg?: MeshConfig): string | null {
  if (!SEAT_RE.test(remoteSeat)) return null;
  const name = peer.seats?.[remoteSeat] ?? `${peer.alias}-${remoteSeat}`;
  if (!SEAT_RE.test(name) || name === "human" || name === bridgeSeat) return null;
  if (ws !== undefined && realLocalSeats(ws).has(name)) return null;
  // One local name belongs to exactly one peer's seat: a hand-edited config that lets two peers
  // reach the same name leaves both refused here rather than letting either act as the other.
  if (cfg) {
    const owner = resolveProxy(cfg, name);
    if (!owner || owner.peer.alias !== peer.alias || owner.seat !== remoteSeat) return null;
    if (cfg.peers.some((q) => q.alias !== peer.alias && resolveProxy({ ...cfg, peers: [q] }, name))) return null;
  }
  return name;
}

/**
 * Record a proxy seat as such (host `mesh:<alias>`), so realLocalSeats never mistakes the seat a
 * peer's message created for one of this workspace's own.
 */
export function markProxySeat(ws: string, peer: MeshPeer, name: string): void {
  // Never re-label a real local seat: that would hide it from every later collision check.
  if (realLocalSeats(ws).has(name)) throw new MeshError("bad_request", "that sender name cannot be mirrored here");
  heartbeat(ws, name, { host: `mesh:${peer.alias}` });
}

/** Which peer and remote seat a local seat name stands for, or null when it is a plain local seat. */
export function resolveProxy(cfg: MeshConfig, localName: string): { peer: MeshPeer; seat: string } | null {
  for (const peer of cfg.peers) {
    if (peer.seats) {
      for (const [remote, local] of Object.entries(peer.seats)) if (local === localName) return { peer, seat: remote };
    }
    if (localName.startsWith(`${peer.alias}-`)) {
      const seat = localName.slice(peer.alias.length + 1);
      if (SEAT_RE.test(seat) && !(peer.seats && seat in peer.seats)) return { peer, seat };
    }
  }
  return null;
}

export function peerByAlias(cfg: MeshConfig, alias: string): MeshPeer | undefined {
  return cfg.peers.find((p) => p.alias === alias);
}
export function peerByFingerprint(cfg: MeshConfig, fingerprint: string): MeshPeer | undefined {
  return cfg.peers.find((p) => p.fingerprint === fingerprint);
}

/**
 * Read-modify-write of config.json under a lock. `fn` receives the current config
 * (throws when there is none) and returns the new one; it is validated before it
 * is written.
 */
export function updateConfig(ws: string, fn: (cfg: MeshConfig) => MeshConfig): MeshConfig {
  fs.mkdirSync(meshDir(ws), { recursive: true, mode: 0o700 });
  return withLock(path.join(meshDir(ws), "config.lock"), () => {
    const cur = loadConfig(ws);
    if (!cur) throw new Error("this workspace has no mesh config; run `agent-bridge mesh init` first");
    const next = fn(structuredClone(cur));
    assertNoSeatCollisions(ws, cur, next);
    saveConfig(ws, next);
    return next;
  });
}

/**
 * A peer that is new or whose seat names changed must not claim a name this workspace's own seats
 * already hold: a local seat called `alpha-zoo` and a peer `alpha` whose caller `zoo` becomes the
 * same name would let the remote caller act with the local seat's authority. Unchanged peers are
 * not re-checked, so an unrelated change (revoke, caps) is never blocked by an older collision.
 */
export function assertNoSeatCollisions(ws: string, before: MeshConfig, after: MeshConfig): void {
  const real = realLocalSeats(ws);
  const was = new Map(before.peers.map((p) => [p.alias, JSON.stringify([p.alias, p.seats ?? null])]));
  const unchanged = (p: MeshPeer) => was.get(p.alias) === JSON.stringify([p.alias, p.seats ?? null]);
  const mapped = new Map<string, string>();
  for (const peer of after.peers) if (unchanged(peer)) for (const local of Object.values(peer.seats ?? {})) mapped.set(local, peer.alias);
  for (const peer of after.peers) {
    if (unchanged(peer)) continue;
    for (const name of real) {
      if (name.startsWith(`${peer.alias}-`)) throw new Error(`peer alias "${peer.alias}": this workspace already has a seat named "${name}", which a remote seat could take over; rename that seat or choose another alias`);
    }
    for (const [remote, local] of Object.entries(peer.seats ?? {})) {
      if (real.has(local)) throw new Error(`peer ${peer.alias}: seats["${remote}"] maps to "${local}", which is already a seat of this workspace`);
      const other = mapped.get(local);
      if (other) throw new Error(`peer ${peer.alias}: seats["${remote}"] maps to "${local}", which peer ${other} already uses`);
      if (after.peers.some((q) => q.alias !== peer.alias && local.startsWith(`${q.alias}-`))) throw new Error(`peer ${peer.alias}: seats["${remote}"] maps to "${local}", inside another peer's namespace`);
      mapped.set(local, peer.alias);
    }
  }
}

/** Parse a caps argument: `all`, `none`, or a comma list of ops. */
export function parseCaps(text: string): string[] {
  const t = text.trim();
  if (t === "all" || t === "*") return ["*"];
  if (t === "none" || t === "") return [];
  const list = t.split(",").map((x) => x.trim()).filter(Boolean);
  for (const x of list) if (!(OPS as readonly string[]).includes(x)) throw new Error(`"${x}" is not a mesh operation (expected all, none, or a list of ${OPS.join(", ")})`);
  return [...new Set(list)];
}

/** What a newly paired peer may do until the owner says otherwise. */
export const DEFAULT_CAPS: string[] = ["message", "list_agents", "status"];
