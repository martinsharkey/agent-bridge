/**
 * server/src/mesh/gateway.ts
 *
 * The mesh daemon for one workspace. It owns every network socket of the mesh: the
 * LAN and WAN transports, the authenticated links, the message mirror, the RPC
 * server for what peers ask of this workspace, the broker for what local tools ask
 * of peers, and presence. Local tools never touch the network; they reach the
 * gateway through files (client.ts).
 *
 * It refuses to start unless this Node can do post-quantum cryptography (Node 24.7+
 * with OpenSSL 3.5+): there is no weaker mode. Only one gateway runs per workspace.
 * Changes to the peer list and capabilities apply live; transport settings (LAN
 * and WAN switches, ports, bootstrap) apply at the next start.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isPidAlive } from "../mailbox.js";
import { Broker } from "./broker.js";
import { gatewayFile, gatewayRunning, rpcDir, type GatewayInfo } from "./client.js";
import { configFile, loadConfig, meshDir, writePrivate, type MeshConfig } from "./config.js";
import { assertPostQuantum, identityExists, loadIdentity, type Identity } from "./identity.js";
import { ConnectionManager } from "./manager.js";
import { Mirror } from "./mirror.js";
import { Presence } from "./presence.js";
import { Link, type LogFn } from "./protocol.js";
import { RpcServer, makeAllow } from "./rpc.js";
import { LanTransport, type LanOptions } from "./transport-lan.js";
import { WanTransport, type SwarmFactory } from "./transport-wan.js";
import type { Transport } from "./transport.js";

const LOG_MAX_BYTES = 5 * 1024 * 1024;

export function logFile(ws: string): string {
  return path.join(meshDir(ws), "gateway.log");
}
function pidFile(ws: string): string {
  return path.join(meshDir(ws), "gateway.pid");
}

/** JSON lines, owner-only, rotated once at 5 MB. Callers pass only non-secret fields. */
export function fileLogger(ws: string, echo = false): LogFn {
  const file = logFile(ws);
  fs.mkdirSync(meshDir(ws), { recursive: true, mode: 0o700 });
  return (level, event, fields = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch {
      /* logging must never take the gateway down */
    }
    if (echo) process.stderr.write(line + "\n");
  };
}

export interface GatewayOptions {
  ws: string;
  log?: LogFn;
  /** Test seams. */
  lan?: Partial<LanOptions>;
  swarm?: SwarmFactory;
  presenceMs?: number;
  beatMs?: number;
}

export class Gateway {
  readonly log: LogFn;
  private identity!: Identity;
  private manager!: ConnectionManager;
  private mirror!: Mirror;
  private broker!: Broker;
  private presence!: Presence;
  private timers: NodeJS.Timeout[] = [];
  private cached: { key: string; cfg: MeshConfig | null } | null = null;
  private startedAt = new Date().toISOString();
  private running = false;
  private appliedKey: string | undefined;

  constructor(private readonly o: GatewayOptions) {
    this.log = o.log ?? fileLogger(o.ws);
  }

  /** The config, re-read only when its file changed. */
  private getConfig = (): MeshConfig | null => {
    let key = "none";
    try {
      const st = fs.statSync(configFile(this.o.ws));
      key = `${st.mtimeMs}:${st.size}`;
    } catch {
      /* no config */
    }
    if (this.cached && this.cached.key === key) return this.cached.cfg;
    let cfg: MeshConfig | null = null;
    try {
      cfg = loadConfig(this.o.ws);
    } catch (e) {
      this.log("error", "config.invalid", { error: e instanceof Error ? e.message : String(e) });
      return this.cached?.cfg ?? null; // keep running on the last good config
    }
    this.cached = { key, cfg };
    return cfg;
  };

  get alias(): string {
    return this.getConfig()?.alias ?? "";
  }

  link(alias: string): Link | undefined {
    return this.manager.link(alias);
  }

  status() {
    return this.manager.status();
  }

  async start(): Promise<void> {
    const ws = this.o.ws;
    assertPostQuantum();
    if (!identityExists(ws)) throw new Error("this workspace has no mesh identity; run `agent-bridge mesh init` first");
    const cfg = this.getConfig();
    if (!cfg) throw new Error("this workspace has no mesh config; run `agent-bridge mesh init` first");
    if (!cfg.enabled) throw new Error("the mesh is switched off in this workspace; run `agent-bridge mesh start`, which switches it on");
    this.takeLock();
    try {
      this.identity = loadIdentity(ws);
      const transports: Transport[] = [];
      if (cfg.lan.enabled) transports.push(new LanTransport({ port: cfg.lan.port, scan: cfg.lan.scan, subnets: cfg.lan.subnets, log: this.log, ...this.o.lan }));
      if (cfg.wan.enabled) transports.push(new WanTransport({ bootstrap: cfg.wan.bootstrap, log: this.log, ...(this.o.swarm ? { swarm: this.o.swarm } : {}) }));
      if (transports.length === 0) throw new Error("both the LAN and the WAN transport are switched off; nothing could connect");

      this.mirror = new Mirror({ ws, getConfig: this.getConfig, getLink: (a) => this.manager.link(a), log: this.log });
      const rpc = new RpcServer({ ws, getConfig: this.getConfig, mirror: this.mirror, log: this.log });
      this.presence = new Presence({ ws, getConfig: this.getConfig, getLink: (a) => this.manager.link(a), log: this.log, ...(this.o.presenceMs ? { intervalMs: this.o.presenceMs } : {}) });
      this.broker = new Broker({ ws, getLink: (a) => this.manager.link(a), log: this.log });
      this.manager = new ConnectionManager({
        identity: this.identity,
        getConfig: this.getConfig,
        transports,
        log: this.log,
        makeLink: (session, peer) =>
          new Link({
            session,
            identity: this.identity,
            allow: makeAllow(() => this.getConfig()?.peers.find((p) => p.alias === peer.alias)),
            handle: rpc.handlerFor(peer.alias),
            log: this.log,
          }),
        onLink: (link, via) => {
          const alias = link.peer.alias;
          this.mirror.linkUp(alias);
          const c = this.getConfig();
          if (c) void this.presence.pollPeer(c, alias);
          this.log("info", "gateway.peer_connected", { peer: alias, via });
          this.beat();
        },
        onUnlink: (alias) => {
          this.log("info", "gateway.peer_disconnected", { peer: alias });
          this.beat();
        },
      });
      await this.manager.start();
      this.mirror.start();
      this.broker.start();
      this.presence.start();
      this.running = true;
      this.beat();
      this.timers.push(setInterval(() => this.beat(), this.o.beatMs ?? 5000));
      // Pairing, revoke and capability changes: the config file changed, so tell the manager.
      this.appliedKey = this.cached?.key;
      this.timers.push(
        setInterval(() => {
          this.getConfig();
          if (this.cached?.key !== this.appliedKey) {
            this.appliedKey = this.cached?.key;
            this.manager.reload();
          }
        }, 2000),
      );
      for (const t of this.timers) t.unref?.();
      this.log("info", "gateway.started", { alias: cfg.alias, peers: cfg.peers.length, lan: cfg.lan.enabled, wan: cfg.wan.enabled, node: process.version });
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  /** Write the heartbeat file other commands read. */
  private beat(): void {
    if (!this.running) return;
    const cfg = this.getConfig();
    const links: GatewayInfo["links"] = {};
    for (const s of this.manager.status()) links[s.alias] = { state: s.connected ? "connected" : "waiting", ...(s.via ? { via: s.via } : {}) };
    const info: GatewayInfo = { pid: process.pid, startedAt: this.startedAt, at: new Date().toISOString(), alias: cfg?.alias ?? "", links, pending: this.mirror.pending() };
    try {
      writePrivate(gatewayFile(this.o.ws), JSON.stringify(info));
    } catch (e) {
      this.log("warn", "gateway.heartbeat_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private takeLock(): void {
    const file = pidFile(this.o.ws);
    fs.mkdirSync(meshDir(this.o.ws), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const held = Number(fs.readFileSync(file, "utf8"));
        // A recycled pid (a crashed gateway's number now held by another process, or by this one in a
        // container) is told apart by the heartbeat: a live gateway refreshes it every few seconds.
        if (isPidAlive(held) && (held !== process.pid || gatewayRunning(this.o.ws))) throw new Error(`a mesh gateway is already running for this workspace (pid ${held})`);
        try {
          fs.unlinkSync(file); // stale
        } catch {
          /* raced */
        }
      }
    }
    throw new Error("could not take the gateway lock");
  }

  async stop(): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.presence?.stop();
    this.broker?.stop();
    this.mirror?.stop();
    await this.manager?.stop().catch(() => {});
    const pidf = pidFile(this.o.ws);
    try {
      if (Number(fs.readFileSync(pidf, "utf8")) === process.pid) fs.unlinkSync(pidf);
    } catch {
      /* not ours or gone */
    }
    try {
      fs.unlinkSync(gatewayFile(this.o.ws));
    } catch {
      /* gone */
    }
    try {
      for (const f of fs.readdirSync(rpcDir(this.o.ws))) fs.unlinkSync(path.join(rpcDir(this.o.ws), f));
    } catch {
      /* none */
    }
    if (wasRunning) this.log("info", "gateway.stopped", {});
  }
}

/** Run the gateway in this process until a signal arrives. */
export async function runGateway(ws: string, opts: { echo?: boolean } = {}): Promise<void> {
  const log = fileLogger(ws, opts.echo);
  const gw = new Gateway({ ws, log });
  await gw.start();
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void gw.stop().finally(resolve);
    };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, stop);
  });
}
