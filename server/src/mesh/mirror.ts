/**
 * server/src/mesh/mirror.ts
 *
 * Messages across the mesh. A remote seat `zoo` of peer `home` is the local seat
 * `home-zoo` (a proxy seat). So:
 *
 *   OUT  a message whose recipient is a proxy seat is delivered to that peer. The
 *        queue is durable and ordered: a peer that is offline gets its messages
 *        when it returns. Delivery is recorded per peer so a restart never
 *        re-sends, and the receiver also ignores an id it has already taken.
 *   IN   a message from a peer is written into the local mailbox as coming from
 *        the sender's proxy seat, through the same `sendMessage` every local
 *        sender uses, so policy (needs, workers.files, lead, ...) applies to it
 *        exactly as to a local one. It keeps its original id, so replyTo, cancel
 *        and decide references match on both sides.
 *
 * What a remote peer can NOT do through here:
 *   - speak as a local seat or as `human`: its sender name is always prefixed
 *     with its alias;
 *   - write to a proxy seat (no relaying through this workspace to a third peer);
 *   - make a bridge-generated reply look like a seat's words: it is attributed to
 *     the proxy seat the request was addressed to, marked generatedBy mesh:<alias>;
 *   - broadcast, unless the owner turned `forwardBroadcasts` on for that peer.
 * A message that arrived over the mesh is never sent back out (loop prevention).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { BRIDGE_SEAT, allMessages, bridgeNotice, bridgeRoot, sendMessage, type Message } from "../mailbox.js";
import { markProxySeat, meshDir, realLocalSeats, proxyName, resolveProxy, writePrivate, type MeshConfig, type MeshPeer } from "./config.js";
import { MeshError, type Link, type LogFn } from "./protocol.js";

const ID = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
const SEAT = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
export const messageArgs = z
  .object({
    id: ID,
    from: SEAT,
    to: z.union([SEAT, z.literal("*")]),
    subject: z.string().max(200).optional(),
    body: z.string().min(1).max(200_000),
    replyTo: ID.optional(),
    needs: z.array(z.string().min(1).max(64)).max(16).optional(),
  })
  .strict();

/** A message older than this is not queued for an offline peer. */
export const QUEUE_TTL_MS = 7 * 24 * 3600_000;
const STATE_KEEP = 20_000;
const SEND_TIMEOUT_MS = 30_000;

interface PeerState {
  /** Ids delivered (or refused for good) to this peer. */
  done: string[];
  /** Ids accepted from this peer. */
  received: string[];
}

export interface MirrorOptions {
  ws: string;
  getConfig: () => MeshConfig | null;
  getLink: (alias: string) => Link | undefined;
  log: LogFn;
  pollMs?: number;
  retryMs?: number;
  now?: () => number;
}

export class Mirror {
  private seen = new Set<string>();
  private queues = new Map<string, Message[]>();
  /** The mailbox file each queued id came from, re-read before every send. */
  private files = new Map<string, string>();
  private states = new Map<string, { done: Set<string>; received: Set<string>; dirty: boolean }>();
  private flushing = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private watcher: fs.FSWatcher | null = null;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly opts: MirrorOptions) {
    this.now = opts.now ?? Date.now;
  }

  private dir(): string {
    return path.join(bridgeRoot(this.opts.ws), "messages");
  }
  private stateFile(alias: string): string {
    return path.join(meshDir(this.opts.ws), `state-${alias}.json`);
  }

  private stateOf(alias: string) {
    let s = this.states.get(alias);
    if (!s) {
      let raw: Partial<PeerState> = {};
      try {
        raw = JSON.parse(fs.readFileSync(this.stateFile(alias), "utf8")) as Partial<PeerState>;
      } catch {
        /* first use */
      }
      s = { done: new Set(Array.isArray(raw.done) ? raw.done.filter((x) => typeof x === "string") : []), received: new Set(Array.isArray(raw.received) ? raw.received.filter((x) => typeof x === "string") : []), dirty: false };
      this.states.set(alias, s);
    }
    return s;
  }

  private save(alias: string): void {
    const s = this.states.get(alias);
    if (!s || !s.dirty) return;
    const trim = (set: Set<string>) => {
      while (set.size > STATE_KEEP) set.delete(set.values().next().value as string);
      return [...set];
    };
    writePrivate(this.stateFile(alias), JSON.stringify({ done: trim(s.done), received: trim(s.received) }));
    s.dirty = false;
  }

  start(): void {
    this.scan();
    try {
      this.watcher = fs.watch(this.dir(), () => this.scan());
      this.watcher.on("error", () => {});
    } catch {
      /* the poll below covers it */
    }
    this.timers.push(setInterval(() => this.scan(), this.opts.pollMs ?? 1000));
    this.timers.push(setInterval(() => this.flushAll(), this.opts.retryMs ?? 15_000));
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const a of this.states.keys()) this.save(a);
  }

  /** A link to `alias` just came up: send whatever waited for it. */
  linkUp(alias: string): void {
    this.scan();
    void this.flush(alias);
  }

  pending(): Record<string, number> {
    return Object.fromEntries([...this.queues].map(([a, q]) => [a, q.length]));
  }

  // --- outbound --------------------------------------------------------------------

  /** Look for message files not seen yet and queue those bound for a peer. */
  scan(): void {
    if (this.stopped) return;
    const cfg = this.opts.getConfig();
    if (!cfg || !cfg.enabled || cfg.peers.length === 0) return;
    let files: string[];
    try {
      files = fs.readdirSync(this.dir()).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    const oldest = this.now() - QUEUE_TTL_MS;
    let queued = false;
    for (const f of files.sort()) {
      if (this.seen.has(f)) continue;
      this.seen.add(f);
      const stamp = Number(f.slice(0, 15));
      if (Number.isFinite(stamp) && stamp < oldest) continue;
      let msg: Message;
      try {
        msg = JSON.parse(fs.readFileSync(path.join(this.dir(), f), "utf8")) as Message;
      } catch {
        continue;
      }
      queued = this.consider(cfg, msg, f) || queued;
    }
    if (queued) this.flushAll();
  }

  private consider(cfg: MeshConfig, msg: Message, file: string): boolean {
    if (!msg || typeof msg.id !== "string" || typeof msg.from !== "string" || typeof msg.to !== "string") return false;
    if (msg.via || msg.refusal || msg.cancelled) return false; // arrived over the mesh, a refusal, or already withdrawn
    if (resolveProxy(cfg, msg.from)) return false; // written by a proxy seat: injected, not ours to send
    const targets: MeshPeer[] = [];
    if (msg.to === "*") targets.push(...cfg.peers.filter((p) => p.forwardBroadcasts));
    else {
      const r = resolveProxy(cfg, msg.to);
      if (r) targets.push(r.peer);
    }
    let any = false;
    for (const p of targets) {
      if (this.stateOf(p.alias).done.has(msg.id)) continue;
      const q = this.queues.get(p.alias) ?? [];
      if (q.some((m) => m.id === msg.id)) continue;
      q.push(msg);
      this.files.set(msg.id, file);
      this.queues.set(p.alias, q);
      any = true;
    }
    return any;
  }

  flushAll(): void {
    for (const alias of this.queues.keys()) void this.flush(alias);
  }

  async flush(alias: string): Promise<void> {
    if (this.stopped || this.flushing.has(alias)) return;
    this.flushing.add(alias);
    try {
      for (;;) {
        const q = this.queues.get(alias);
        const msg = q?.[0];
        const link = this.opts.getLink(alias);
        const cfg = this.opts.getConfig();
        const peer = cfg?.peers.find((p) => p.alias === alias);
        if (!q || !msg || !link || link.closed || !cfg || !peer) return;
        if (this.withdrawn(msg)) {
          // Cancelled or deleted locally before it left: it never goes out.
          this.finish(alias, q, msg);
          this.opts.log("info", "mirror.dropped_withdrawn", { peer: alias, id: msg.id });
          continue;
        }
        // The owner's settings are checked again at the moment of sending, not only when the
        // message was queued: a broadcast the owner has since switched off, or a message that
        // waited out the queue limit while the peer was away, is dropped, not delivered late.
        if (msg.to === "*" && !peer.forwardBroadcasts) {
          this.finish(alias, q, msg);
          this.opts.log("info", "mirror.dropped_broadcasts_off", { peer: alias, id: msg.id });
          continue;
        }
        if (this.expired(msg)) {
          this.finish(alias, q, msg);
          if (msg.to !== "*") {
            try {
              bridgeNotice(this.opts.ws, msg.from, `mesh: your message ${msg.id} to ${msg.to} was not delivered: it waited more than 7 days for ${alias} to be reachable`, { subject: "mesh", replyTo: msg.id });
            } catch {
              /* the sender may not be addressable; the log has it */
            }
          }
          this.opts.log("info", "mirror.dropped_expired", { peer: alias, id: msg.id });
          continue;
        }
        const remote = msg.to === "*" ? "*" : resolveProxy(cfg, msg.to)?.seat;
        if (!remote) {
          q.shift();
          continue;
        }
        const args = {
          id: msg.id,
          from: msg.from,
          to: remote,
          ...(msg.subject ? { subject: msg.subject } : {}),
          body: msg.body,
          ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
          ...(msg.needs && msg.needs.length > 0 ? { needs: msg.needs } : {}),
        };
        try {
          const res = (await link.call("message", args, SEND_TIMEOUT_MS)) as { refused?: boolean; body?: string } | null;
          this.finish(alias, q, msg);
          if (res?.refused) this.relayRefusal(cfg, peer, msg, String(res.body ?? "refused"));
          this.opts.log("info", "mirror.delivered", { peer: alias, id: msg.id });
        } catch (e) {
          if (e instanceof MeshError && (e.code === "forbidden" || e.code === "bad_request" || e.code === "unknown_op" || e.code === "failed")) {
            // A refusal that waiting will not cure. Tell the sender once, then stop retrying.
            this.finish(alias, q, msg);
            try {
              bridgeNotice(this.opts.ws, msg.from, `mesh: your message ${msg.id} to ${msg.to} was not delivered: ${e.message}`, { subject: "mesh", replyTo: msg.id });
            } catch {
              /* the sender may not be addressable; the log has it */
            }
            this.opts.log("warn", "mirror.refused", { peer: alias, id: msg.id, code: e.code });
            continue;
          }
          this.opts.log("debug", "mirror.retry_later", { peer: alias, id: msg.id, reason: e instanceof Error ? e.message : String(e) });
          return; // offline, busy or timed out: try again on the next link-up or retry tick
        }
      }
    } finally {
      this.flushing.delete(alias);
    }
  }

  /** True when the message is older than the queue limit (by its own timestamp, else its file's). */
  private expired(msg: Message): boolean {
    const at = Date.parse(String((msg as { ts?: unknown }).ts ?? ""));
    const stamp = Number.isFinite(at) ? at : Number((this.files.get(msg.id) ?? "").slice(0, 15));
    return Number.isFinite(stamp) && stamp < this.now() - QUEUE_TTL_MS;
  }

  /** True when the queued message's file is gone or the message was cancelled since it was queued. */
  private withdrawn(msg: Message): boolean {
    const file = this.files.get(msg.id);
    if (!file) return false;
    try {
      const now = JSON.parse(fs.readFileSync(path.join(this.dir(), file), "utf8")) as Message;
      return Boolean(now.cancelled);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private finish(alias: string, q: Message[], msg: Message): void {
    q.shift();
    if (![...this.queues.values()].some((o) => o.some((m) => m.id === msg.id))) this.files.delete(msg.id);
    const s = this.stateOf(alias);
    s.done.add(msg.id);
    s.dirty = true;
    this.save(alias);
  }

  /** The peer's workspace refused our message by policy: answer the sender as the addressee would. */
  private relayRefusal(cfg: MeshConfig, peer: MeshPeer, msg: Message, body: string): void {
    try {
      const addressee = msg.to === "*" ? proxyName(peer, "agent-bridge", BRIDGE_SEAT, this.opts.ws, cfg) : msg.to;
      if (!addressee || realLocalSeats(this.opts.ws).has(addressee)) return;
      sendMessage(this.opts.ws, addressee, msg.from, body, { replyTo: msg.id, subject: "refused", via: `mesh:${peer.alias}`, generatedBy: `mesh:${peer.alias}` });
    } catch (e) {
      this.opts.log("warn", "mirror.refusal_relay_failed", { peer: peer.alias, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // --- inbound -----------------------------------------------------------------------

  /** The `message` RPC: take one message from `peer`. Idempotent by id. */
  handleInbound(peer: MeshPeer, raw: unknown): { delivered?: true; duplicate?: true; refused?: true; ignored?: string; body?: string } {
    const parsed = messageArgs.safeParse(raw);
    if (!parsed.success) throw new MeshError("bad_request", "the message is malformed");
    const a = parsed.data;
    const cfg = this.opts.getConfig();
    if (!cfg || !cfg.enabled || !cfg.peers.some((p) => p.alias === peer.alias && p.fingerprint === peer.fingerprint)) throw new MeshError("forbidden", "this workspace no longer accepts messages from you");
    const state = this.stateOf(peer.alias);
    const remember = () => {
      state.received.add(a.id);
      state.dirty = true;
      this.save(peer.alias);
    };
    if (state.received.has(a.id)) return { delivered: true, duplicate: true };

    if (a.to === "*") {
      if (!peer.forwardBroadcasts) {
        remember();
        return { ignored: "this workspace does not accept broadcasts from you" };
      }
    } else {
      if (a.to === BRIDGE_SEAT) throw new MeshError("bad_request", "that recipient is not a seat");
      if (resolveProxy(cfg, a.to)) throw new MeshError("bad_request", "that seat is a remote seat here; messages are not relayed between peers");
    }

    const bridge = a.from === BRIDGE_SEAT;
    let from: string | null;
    if (!bridge) from = proxyName(peer, a.from, BRIDGE_SEAT, this.opts.ws, cfg);
    else {
      // A bridge-generated reply (CANCELLED, a refusal notice): attribute it to the proxy seat
      // the original request was addressed to, so a waiting ask() resolves; never to a local seat.
      const orig = a.replyTo ? allMessages(this.opts.ws).find((m) => m.id === a.replyTo) : undefined;
      const target = orig ? resolveProxy(cfg, orig.to) : null;
      if (orig && target && target.peer.alias === peer.alias) {
        if (orig.cancelled && /^CANCELLED/.test(a.body)) {
          remember();
          return { delivered: true, duplicate: true }; // we cancelled it ourselves and already told the sender
        }
        // The original addressee is a name this peer owns; refuse it when a real local seat holds it.
        from = realLocalSeats(this.opts.ws).has(orig.to) ? null : orig.to;
      } else from = proxyName(peer, "agent-bridge", BRIDGE_SEAT, this.opts.ws, cfg);
    }
    if (!from) throw new MeshError("bad_request", "that sender name cannot be mirrored here");

    const via = `mesh:${peer.alias}`;
    markProxySeat(this.opts.ws, peer, from);
    const sent = sendMessage(this.opts.ws, from, a.to, a.body, {
      ...(a.subject ? { subject: a.subject } : {}),
      ...(a.replyTo ? { replyTo: a.replyTo } : {}),
      ...(a.needs ? { needs: a.needs } : {}),
      id: a.id,
      via,
      ...(bridge ? { generatedBy: via } : {}),
    });
    remember();
    this.opts.log("info", "mirror.received", { peer: peer.alias, id: a.id, to: a.to, from });
    if (sent.refusal) return { refused: true, body: sent.body };
    return { delivered: true };
  }
}
