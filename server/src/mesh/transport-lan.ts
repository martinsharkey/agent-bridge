/**
 * server/src/mesh/transport-lan.ts
 *
 * Finding and reaching paired peers on the local network.
 *
 *   - A TCP listener on each PRIVATE interface address (RFC1918) and nowhere else:
 *     never 0.0.0.0. If the configured port is taken (a second workspace on this
 *     machine) it falls back to a free port; discovery announces the real one.
 *   - mDNS / DNS-SD service `_agent-bridge._tcp.local`. The announcement carries
 *     only opaque per-peer tags (HMAC of the pairing secret), so a bystander learns
 *     that a gateway exists but not whose, and a peer recognises its pair by tag.
 *     The mDNS socket is bound to the multicast group address 224.0.0.251, not to
 *     0.0.0.0, so it receives only multicast traffic. That binding is unavailable
 *     on Windows; there, use `mesh.lan.scan` or a static `lan` address on the peer.
 *   - Optional active scan (mesh.lan.scan): connect to the mesh port across the
 *     private subnets named in config (or the interface's own subnet, capped).
 *   - A static `lan: {host, port}` on a peer is dialled directly.
 *
 * Every address learned from the network is checked to be private before it is
 * dialled, so a forged mDNS record cannot aim the gateway at the internet. A
 * dialled host is untrusted until the TLS channel and identity handshake pass.
 */
import * as crypto from "node:crypto";
import * as net from "node:net";
import * as os from "node:os";
import { isLanHost, isPrivateV4, parseSubnet, type MeshPeer } from "./config.js";
import type { LogFn } from "./protocol.js";
import type { PeerState, RawConn, Transport } from "./transport.js";

export const SERVICE = "_agent-bridge._tcp.local";
const CONNECT_TIMEOUT_MS = 3000;
const SCAN_CONNECT_TIMEOUT_MS = 700;
const DIAL_COOLDOWN_MS = 15_000;
const MAX_CACHE = 256;

/** The opaque tag a peer's gateways announce and look for. */
export function lanTag(pairingSecret: string): string {
  return crypto.createHmac("sha256", Buffer.from(pairingSecret, "base64")).update("agent-bridge lan tag v1").digest().subarray(0, 16).toString("base64url");
}

export interface MdnsLike {
  on(ev: string, fn: (...a: any[]) => void): unknown;
  query(q: object): unknown;
  respond(r: object): unknown;
  destroy(cb?: () => void): unknown;
}
export type MdnsFactory = (iface: string) => Promise<MdnsLike>;

async function defaultMdns(iface: string): Promise<MdnsLike> {
  if (process.platform === "win32") throw new Error("mDNS discovery is not available on Windows (it needs a multicast-address bind); use mesh.lan.scan or a static lan address on the peer");
  const name = "multicast-dns";
  let mod: { default: (o: object) => MdnsLike };
  try {
    mod = await import(name);
  } catch {
    throw new Error("mDNS discovery needs the multicast-dns package (an optional dependency); run `npm install` in agent-bridge/server");
  }
  // bind: the multicast group address, so the socket sees multicast only (never 0.0.0.0).
  // interface: one private interface address per socket.
  return mod.default({ bind: "224.0.0.251", interface: iface });
}

export interface LanOptions {
  port: number;
  scan: boolean;
  subnets: string[];
  log: LogFn;
  /** Private interface addresses to listen on. Default: this machine's. */
  addresses?: () => Array<{ address: string; cidr?: string }>;
  /** `null` turns mDNS off. */
  mdns?: MdnsFactory | null;
  /** Also listen on 127.0.0.1 (two workspaces on one machine; tests). */
  loopback?: boolean;
  queryIntervalMs?: number;
  scanIntervalMs?: number;
}

export function privateAddresses(): Array<{ address: string; cidr?: string }> {
  const out: Array<{ address: string; cidr?: string }> = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if ((i.family === "IPv4" || (i.family as unknown) === 4) && !i.internal && isPrivateV4(i.address)) out.push({ address: i.address, cidr: i.cidr ?? undefined });
    }
  }
  return out;
}

function ipToInt(ip: string): number {
  const o = ip.split(".").map(Number);
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}
function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** The hosts a scan covers: configured subnets, else each interface's own subnet (narrowed to a /22 when it is wider). */
export function scanTargets(subnets: string[], own: Array<{ address: string; cidr?: string }>): string[] {
  const ranges: Array<{ base: number; len: number }> = [];
  if (subnets.length > 0) for (const s of subnets) ranges.push(parseSubnet(s));
  else {
    for (const a of own) {
      const len = Math.max(Number(a.cidr?.split("/")[1] ?? 24), 22);
      const mask = (0xffffffff << (32 - len)) >>> 0;
      ranges.push({ base: (ipToInt(a.address) & mask) >>> 0, len: Math.min(len, 30) });
    }
  }
  // This machine's own address is included: dial() skips our own listener by address and port,
  // and a second workspace on this machine listens on the same address at another port.
  const hosts = new Set<string>();
  for (const r of ranges) {
    const size = 2 ** (32 - r.len);
    for (let i = 1; i < size - 1; i++) hosts.add(intToIp((r.base + i) >>> 0));
  }
  return [...hosts];
}

interface Seen {
  port?: number;
  target?: string;
  tags: Set<string>;
  addrs: Map<string, Set<string>>; // target -> addresses
  at: number;
}

export class LanTransport implements Transport {
  readonly name = "lan" as const;
  private onConn: ((c: RawConn) => void) | null = null;
  private servers: net.Server[] = [];
  private listenPort = 0;
  private listenAddrs: string[] = [];
  private mdns: MdnsLike[] = [];
  private instance = `ab-${crypto.randomBytes(4).toString("hex")}`;
  private peers: MeshPeer[] = [];
  private state: PeerState = { connected: () => false, anyDisconnected: () => false };
  private seen = new Map<string, Seen>();
  private dialing = new Set<string>();
  private lastDial = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private scanning = false;
  private stopped = false;

  constructor(private readonly opts: LanOptions) {}

  private addrs(): Array<{ address: string; cidr?: string }> {
    // A caller-supplied provider is a test seam and is trusted; the real one is private addresses only.
    return this.opts.addresses ? this.opts.addresses() : privateAddresses();
  }

  async start(onConn: (c: RawConn) => void): Promise<void> {
    this.onConn = onConn;
    await this.listenAll();
    if (this.opts.mdns !== null) await this.startMdns();
    this.timers.push(setInterval(() => this.tick(), this.opts.queryIntervalMs ?? 10_000));
    this.timers.push(setInterval(() => this.announce(), 60_000));
    for (const t of this.timers) t.unref?.();
  }

  // --- listening ---------------------------------------------------------------

  private async listenAll(): Promise<void> {
    const hosts = this.addrs().map((a) => a.address);
    if (this.opts.loopback) hosts.push("127.0.0.1");
    if (hosts.length === 0) {
      this.opts.log("warn", "lan.no_private_address", {});
      return;
    }
    const bindOne = (host: string, port: number) =>
      new Promise<net.Server>((resolve, reject) => {
        const srv = net.createServer((sock) => this.accept(sock));
        srv.maxConnections = 32;
        srv.once("error", reject);
        srv.listen(port, host, () => {
          srv.removeListener("error", reject);
          srv.on("error", (e) => this.opts.log("warn", "lan.listener_error", { error: e.message }));
          resolve(srv);
        });
      });
    let first: net.Server;
    try {
      first = await bindOne(hosts[0], this.opts.port);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
      first = await bindOne(hosts[0], 0);
      this.opts.log("info", "lan.port_in_use", { wanted: this.opts.port });
    }
    this.servers.push(first);
    this.listenPort = (first.address() as net.AddressInfo).port;
    this.listenAddrs.push(hosts[0]);
    for (const h of hosts.slice(1)) {
      try {
        this.servers.push(await bindOne(h, this.listenPort));
        this.listenAddrs.push(h);
      } catch (e) {
        this.opts.log("warn", "lan.bind_failed", { host: h, error: (e as Error).message });
      }
    }
    this.opts.log("info", "lan.listening", { addresses: this.listenAddrs, port: this.listenPort });
  }

  private accept(sock: net.Socket): void {
    if (this.stopped || !sock.remoteAddress || !isLanHost(sock.remoteAddress.replace(/^::ffff:/, ""))) {
      sock.destroy();
      return;
    }
    sock.on("error", () => {});
    this.onConn?.({ duplex: sock, initiator: false, via: "lan", remote: sock.remoteAddress });
  }

  get port(): number {
    return this.listenPort;
  }

  // --- dialling ------------------------------------------------------------------

  private dial(host: string, port: number, probe = false): void {
    if (this.stopped || !isLanHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (this.listenAddrs.includes(host) && port === this.listenPort) return;
    const key = `${host}:${port}`;
    const now = Date.now();
    if (this.dialing.has(key) || (!probe && now - (this.lastDial.get(key) ?? 0) < DIAL_COOLDOWN_MS)) return;
    this.dialing.add(key);
    this.lastDial.set(key, now);
    if (this.lastDial.size > MAX_CACHE) this.lastDial.delete(this.lastDial.keys().next().value as string);
    const sock = net.connect({ host, port });
    sock.setTimeout(probe ? SCAN_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
    const end = () => this.dialing.delete(key);
    sock.once("connect", () => {
      sock.setTimeout(0);
      end();
      sock.on("error", () => {});
      this.onConn?.({ duplex: sock, initiator: true, via: "lan", remote: host });
    });
    sock.once("timeout", () => {
      sock.destroy();
      end();
    });
    sock.once("error", () => {
      sock.destroy();
      end();
    });
  }

  // --- peers -----------------------------------------------------------------------

  setPeers(peers: MeshPeer[], state: PeerState): void {
    this.peers = peers;
    this.state = state;
    if (this.mdns.length > 0) this.announce();
    this.tick();
  }

  private tags(): Map<string, MeshPeer> {
    return new Map(this.peers.map((p) => [lanTag(p.pairingSecret), p]));
  }

  private tick(): void {
    if (this.stopped || !this.onConn) return;
    for (const p of this.peers) if (p.lan && !this.state.connected(p.alias)) this.dial(p.lan.host, p.lan.port);
    if (this.peers.length > 0 && this.state.anyDisconnected()) {
      for (const m of this.mdns) {
        try {
          m.query({ questions: [{ name: SERVICE, type: "PTR" }] });
        } catch {
          /* ignore */
        }
      }
      void this.scanOnce();
    }
  }

  // --- mDNS ------------------------------------------------------------------------

  private async startMdns(): Promise<void> {
    const factory = this.opts.mdns ?? defaultMdns;
    for (const a of this.addrs()) {
      try {
        const m = await factory(a.address);
        m.on("error", (e: Error) => this.opts.log("warn", "lan.mdns_error", { error: e.message }));
        m.on("warning", () => {});
        m.on("query", (q: { questions?: Array<{ name: string }> }) => this.onQuery(m, q));
        m.on("response", (r: MdnsPacket) => this.onResponse(r));
        this.mdns.push(m);
      } catch (e) {
        this.opts.log("warn", "lan.mdns_unavailable", { address: a.address, error: (e as Error).message });
        break;
      }
    }
  }

  private records(): { answers: object[]; additionals: object[] } | null {
    const tags = [...this.tags().keys()];
    if (tags.length === 0 || this.listenPort === 0) return null; // no peers: stay invisible
    const inst = `${this.instance}.${SERVICE}`;
    const host = `${this.instance}.local`;
    return {
      answers: [
        { name: SERVICE, type: "PTR", ttl: 120, data: inst },
        { name: inst, type: "SRV", ttl: 120, data: { port: this.listenPort, target: host, priority: 0, weight: 0 } },
        { name: inst, type: "TXT", ttl: 120, data: [Buffer.from("v=1"), ...tags.slice(0, 8).map((t) => Buffer.from(`t=${t}`))] },
      ],
      additionals: this.listenAddrs.filter(isLanHost).map((a) => ({ name: host, type: "A", ttl: 120, data: a })),
    };
  }

  private announce(): void {
    const r = this.records();
    if (!r) return;
    for (const m of this.mdns) {
      try {
        m.respond(r);
      } catch {
        /* ignore */
      }
    }
  }

  private onQuery(m: MdnsLike, q: { questions?: Array<{ name: string }> }): void {
    if (!q.questions?.some((x) => x.name === SERVICE || x.name === `${this.instance}.${SERVICE}` || x.name === `${this.instance}.local`)) return;
    const r = this.records();
    if (!r) return;
    try {
      m.respond(r);
    } catch {
      /* ignore */
    }
  }

  private onResponse(r: MdnsPacket): void {
    const all = [...(r.answers ?? []), ...(r.additionals ?? [])];
    if (all.length > 200) return;
    const touched = new Set<string>();
    for (const rec of all) {
      if (typeof rec.name !== "string") continue;
      if (rec.type === "SRV" && rec.name.endsWith(`.${SERVICE}`) && rec.name !== `${this.instance}.${SERVICE}`) {
        const d = rec.data as { port?: number; target?: string };
        if (typeof d?.port !== "number" || typeof d.target !== "string") continue;
        const e = this.entry(rec.name);
        e.port = d.port;
        e.target = d.target;
        touched.add(rec.name);
      } else if (rec.type === "TXT" && rec.name.endsWith(`.${SERVICE}`) && rec.name !== `${this.instance}.${SERVICE}`) {
        const e = this.entry(rec.name);
        for (const b of (Array.isArray(rec.data) ? rec.data : []) as Array<Buffer | string>) {
          const s = b.toString();
          if (s.startsWith("t=") && s.length < 40) e.tags.add(s.slice(2));
        }
        touched.add(rec.name);
      } else if (rec.type === "A" && typeof rec.data === "string" && isLanHost(rec.data)) {
        for (const e of this.seen.values()) {
          const set = e.addrs.get(rec.name) ?? new Set<string>();
          set.add(rec.data);
          e.addrs.set(rec.name, set);
        }
      }
    }
    for (const name of touched) this.consider(this.seen.get(name));
    // An A record may arrive after its SRV in a later packet.
    if (touched.size === 0) for (const e of this.seen.values()) this.consider(e);
  }

  private entry(name: string): Seen {
    let e = this.seen.get(name);
    if (!e) {
      if (this.seen.size >= MAX_CACHE) this.seen.delete(this.seen.keys().next().value as string);
      e = { tags: new Set(), addrs: new Map(), at: Date.now() };
      this.seen.set(name, e);
    }
    e.at = Date.now();
    return e;
  }

  private consider(e: Seen | undefined): void {
    if (!e || e.port === undefined || !e.target) return;
    const mine = this.tags();
    for (const t of e.tags) {
      const peer = mine.get(t);
      if (!peer || this.state.connected(peer.alias)) continue;
      for (const addr of e.addrs.get(e.target) ?? []) this.dial(addr, e.port);
    }
  }

  // --- scanning --------------------------------------------------------------------

  private async scanOnce(): Promise<void> {
    if (!this.opts.scan || this.scanning || this.stopped) return;
    const last = this.lastDial.get("scan") ?? 0;
    if (Date.now() - last < (this.opts.scanIntervalMs ?? 120_000)) return;
    this.lastDial.set("scan", Date.now());
    this.scanning = true;
    try {
      const hosts = scanTargets(this.opts.subnets, this.addrs());
      this.opts.log("info", "lan.scan", { hosts: hosts.length, port: this.opts.port });
      let i = 0;
      const worker = async () => {
        while (i < hosts.length && !this.stopped && this.state.anyDisconnected()) {
          const h = hosts[i++];
          this.dial(h, this.opts.port, true);
          if (i % 32 === 0) await new Promise((r) => setTimeout(r, 50));
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
    } finally {
      this.scanning = false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const m of this.mdns) {
      try {
        m.destroy();
      } catch {
        /* ignore */
      }
    }
    this.mdns = [];
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers = [];
  }

  describe(): Record<string, unknown> {
    return { listening: this.listenAddrs, port: this.listenPort, mdns: this.mdns.length, scan: this.opts.scan };
  }
}

interface MdnsPacket {
  answers?: Array<{ name: string; type: string; data: unknown }>;
  additionals?: Array<{ name: string; type: string; data: unknown }>;
}
