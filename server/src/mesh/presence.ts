/**
 * server/src/mesh/presence.ts
 *
 * Keeps the remote seats visible here. Every interval the gateway asks each
 * connected peer for its seats (the peer must have granted `list_agents`) and
 * heartbeats the live ones as proxy seats, so `list_agents` and `status` show
 * `home-zoo` as present. A seat that is gone, stale, or whose link dropped is not
 * heartbeated again and goes stale here on its own.
 */
import { BRIDGE_SEAT, heartbeat } from "../mailbox.js";
import { proxyName, type MeshConfig } from "./config.js";
import type { Link, LogFn } from "./protocol.js";

const BEAT_MS = 30_000;
const SEAT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface PresenceOptions {
  ws: string;
  getConfig: () => MeshConfig | null;
  getLink: (alias: string) => Link | undefined;
  log: LogFn;
  intervalMs?: number;
}

interface RemoteAgent {
  name?: unknown;
  alive?: unknown;
  stale?: unknown;
  host?: unknown;
  product?: unknown;
  ide?: unknown;
  llm?: unknown;
  inbox?: unknown;
}

const str = (v: unknown, max = 200): string | undefined => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined);

export class Presence {
  private timer: NodeJS.Timeout | null = null;
  private denied = new Set<string>();

  constructor(private readonly o: PresenceOptions) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.o.intervalMs ?? 15_000);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Poll every connected peer once. Exposed for tests and for a link coming up. */
  async poll(): Promise<void> {
    const cfg = this.o.getConfig();
    if (!cfg || !cfg.enabled) return;
    await Promise.all(cfg.peers.map((p) => this.pollPeer(cfg, p.alias)));
  }

  async pollPeer(cfg: MeshConfig, alias: string): Promise<void> {
    const link = this.o.getLink(alias);
    const peer = cfg.peers.find((p) => p.alias === alias);
    if (!link || link.closed || !peer) return;
    let res: { alias?: unknown; agents?: unknown };
    try {
      res = (await link.call("list_agents", {}, 10_000)) as typeof res;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!this.denied.has(alias)) this.o.log("debug", "presence.unavailable", { peer: alias, reason: msg });
      this.denied.add(alias);
      return;
    }
    this.denied.delete(alias);
    const remoteAlias = str(res?.alias, 12);
    if (!remoteAlias || !Array.isArray(res.agents)) return;
    for (const a of res.agents.slice(0, 200) as RemoteAgent[]) {
      const full = str(a?.name, 64);
      if (!full || a.alive !== true || a.stale === true || !full.startsWith(`${remoteAlias}-`)) continue;
      const seat = full.slice(remoteAlias.length + 1);
      if (!SEAT_RE.test(seat) || seat === BRIDGE_SEAT || seat === "human") continue;
      const local = proxyName(peer, seat, BRIDGE_SEAT, this.o.ws, cfg);
      if (!local) continue;
      try {
        heartbeat(this.o.ws, local, {
          host: `mesh:${alias}`,
          ...(str(a.product) ? { product: str(a.product) } : {}),
          ...(str(a.ide) ? { ide: str(a.ide) } : {}),
          ...(str(a.llm) ? { llm: str(a.llm), llmSource: "declared" as const } : {}),
          ...(str(a.inbox) ? { inbox: str(a.inbox) } : {}),
          beatEveryMs: BEAT_MS,
        });
      } catch (e) {
        this.o.log("warn", "presence.heartbeat_failed", { peer: alias, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
