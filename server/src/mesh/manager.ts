/**
 * server/src/mesh/manager.ts
 *
 * Turns raw connections from the transports into authenticated Links, keeps at
 * most one live link per peer, and keeps the transports told who is paired.
 *
 * Per connection: post-quantum TLS channel, then the pinned-key identity
 * handshake, then (only then) a Link. A caller that fails any step is closed
 * without learning anything. At most MAX_HANDSHAKES run at once.
 *
 * Two peers often dial each other at the same moment (or one over the LAN and one
 * over the WAN). Both sides apply the same rule, so both keep the same link: the
 * one whose initiator has the lower key fingerprint. A newer link from the SAME
 * initiator replaces the older, which is presumably stale.
 */
import { authenticate, openChannel, type AuthedSession } from "./channel.js";
import type { MeshConfig, MeshPeer } from "./config.js";
import type { Identity } from "./identity.js";
import type { Link, LogFn } from "./protocol.js";
import type { PeerState, RawConn, Transport } from "./transport.js";

const MAX_HANDSHAKES = 16;

export interface ManagerOptions {
  identity: Identity;
  /** The live config. Called on every connection and reload. */
  getConfig: () => MeshConfig | null;
  transports: Transport[];
  log: LogFn;
  /** Build the Link for an authenticated session (the gateway supplies allow/handle). */
  makeLink: (session: AuthedSession, peer: MeshPeer) => Link;
  /** A link is up and registered. */
  onLink?: (link: Link, via: "lan" | "wan") => void;
  /** A link went away. */
  onUnlink?: (alias: string) => void;
}

interface Entry {
  link: Link;
  initiatorFp: string;
  via: "lan" | "wan";
  since: number;
}

export class ConnectionManager implements PeerState {
  private entries = new Map<string, Entry>();
  private handshakes = 0;
  private started = false;

  constructor(private readonly opts: ManagerOptions) {}

  async start(): Promise<void> {
    this.started = true;
    for (const t of this.opts.transports) {
      try {
        await t.start((c) => void this.handle(c));
      } catch (e) {
        this.opts.log("error", "transport.start_failed", { transport: t.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    this.reload();
  }

  /** Re-read the config: drop links to peers no longer paired and tell the transports. */
  reload(): void {
    if (!this.started) return;
    const cfg = this.opts.getConfig();
    const peers = cfg && cfg.enabled ? cfg.peers : [];
    for (const [alias, e] of [...this.entries]) {
      const peer = peers.find((p) => p.alias === alias);
      if (!peer || peer.fingerprint !== e.link.peer.fingerprint) e.link.close(peer ? "peer key changed" : "peer revoked");
    }
    for (const t of this.opts.transports) t.setPeers(peers, this);
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const e of [...this.entries.values()]) e.link.close("gateway stopping");
    await Promise.all(this.opts.transports.map((t) => t.stop()));
  }

  // PeerState
  connected(alias: string): boolean {
    return this.entries.has(alias);
  }
  anyDisconnected(): boolean {
    const cfg = this.opts.getConfig();
    return !!cfg && cfg.peers.some((p) => !this.entries.has(p.alias));
  }

  link(alias: string): Link | undefined {
    return this.entries.get(alias)?.link;
  }

  status(): Array<{ alias: string; connected: boolean; via?: "lan" | "wan"; since?: string }> {
    const cfg = this.opts.getConfig();
    return (cfg?.peers ?? []).map((p) => {
      const e = this.entries.get(p.alias);
      return { alias: p.alias, connected: !!e, ...(e ? { via: e.via, since: new Date(e.since).toISOString() } : {}) };
    });
  }

  private async handle(raw: RawConn): Promise<void> {
    if (!this.started || this.handshakes >= MAX_HANDSHAKES) {
      raw.duplex.destroy();
      return;
    }
    this.handshakes++;
    try {
      const cfg = this.opts.getConfig();
      if (!cfg || !cfg.enabled) throw new Error("mesh is off");
      const channel = await openChannel(raw.duplex, raw.initiator);
      const session = await authenticate(channel, { identity: this.opts.identity, alias: cfg.alias }, (fp) => this.opts.getConfig()?.peers.find((p) => p.fingerprint === fp));
      this.register(session, raw);
    } catch (e) {
      this.opts.log("debug", "link.refused", { via: raw.via, remote: raw.remote, reason: e instanceof Error ? e.message : String(e) });
      raw.duplex.destroy();
    } finally {
      this.handshakes--;
    }
  }

  private register(session: AuthedSession, raw: RawConn): void {
    const cfg = this.opts.getConfig();
    const peer = cfg?.peers.find((p) => p.fingerprint === session.peer.fingerprint);
    if (!cfg || !cfg.enabled || !peer) {
      session.conn.close();
      return;
    }
    const initiatorFp = raw.initiator ? this.opts.identity.fingerprint : peer.fingerprint;
    const existing = this.entries.get(peer.alias);
    if (existing && !existing.link.closed) {
      const keepNew = initiatorFp < existing.initiatorFp || initiatorFp === existing.initiatorFp;
      if (!keepNew) {
        this.opts.log("debug", "link.duplicate_dropped", { peer: peer.alias, via: raw.via });
        session.conn.close();
        return;
      }
      existing.link.close("replaced by a preferred link");
    }
    const link = this.opts.makeLink(session, peer);
    const entry: Entry = { link, initiatorFp, via: raw.via, since: Date.now() };
    this.entries.set(peer.alias, entry);
    link.onClose(() => {
      if (this.entries.get(peer.alias) === entry) {
        this.entries.delete(peer.alias);
        this.opts.onUnlink?.(peer.alias);
        // Dial again now rather than wait for the next timer.
        if (this.started) this.reload();
      }
    });
    this.opts.log("info", "link.up", { peer: peer.alias, via: raw.via, initiator: raw.initiator });
    this.opts.onLink?.(link, raw.via);
  }
}
