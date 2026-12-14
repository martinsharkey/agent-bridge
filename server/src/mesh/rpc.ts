/**
 * server/src/mesh/rpc.ts
 *
 * What a paired peer may ask this workspace to do, op by op. Every op runs the
 * workspace's own mailbox function, so the existing authority rules (issuer, lead,
 * interruptibleBy, policy) apply unchanged. The peer's seat `zoo` is the local
 * proxy seat `<alias>-zoo`; that name is the `by` of every call, which is why a
 * peer can neither act as a local seat nor as the reserved `human` seat.
 *
 * Wire names (the caller's view): the caller's own seats are plain (`zoo`), this
 * workspace's seats are `<this alias>-<seat>`. Requests carry `as` (the caller's
 * seat) and `seat` (a plain seat of THIS workspace).
 *
 * Nothing here returns a filesystem path, and an error text is scrubbed of paths
 * before it leaves; anything unexpected becomes a generic "failed" in protocol.ts.
 */
import * as os from "node:os";
import { z } from "zod";
import {
  BRIDGE_SEAT,
  allMessages,
  bridgeStatus,
  cancelRequest,
  decideApproval,
  dropQueued,
  interruptSeat,
  listAgents,
  listQueue,
  reloadSeat,
  reorderQueue,
  requestUpdateCheck,
  type Message,
} from "../mailbox.js";
import { hasCap, markProxySeat, proxyName, resolveProxy, type MeshConfig, type MeshPeer, type Op } from "./config.js";
import type { Mirror } from "./mirror.js";
import { MeshError, type LogFn } from "./protocol.js";

/** Which capability each wire op needs (`op:capability` pairs; `cancel` rides on `message`). */
const OP_CAP_TEXT =
  "message:message cancel:message list_agents:list_agents status:status transcript:transcript queue:queue queue_drop:queue_drop queue_reorder:queue_reorder interrupt:interrupt decide:decide reload:reload update_check:update_check";
export const OP_CAP: Record<string, Op> = Object.fromEntries(OP_CAP_TEXT.split(" ").map((pair) => pair.split(":") as [string, Op]));

/** The `allow` check for a Link: the peer's capabilities are re-read on every request. */
export function makeAllow(getPeer: () => MeshPeer | undefined): (op: string) => boolean {
  return (op) => {
    const cap = OP_CAP[op];
    const peer = getPeer();
    return !!cap && !!peer && hasCap(peer, cap);
  };
}

const SEAT = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const ID = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
const REASON = z.string().max(500);
const SCHEMAS = {
  cancel: z.object({ as: SEAT, id: ID, reason: REASON.optional() }).strict(),
  list_agents: z.object({}).strict(),
  status: z.object({}).strict(),
  transcript: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
  queue: z.object({ as: SEAT, seat: SEAT }).strict(),
  queue_drop: z.object({ as: SEAT, seat: SEAT, id: ID, reason: REASON.optional() }).strict(),
  queue_reorder: z.object({ as: SEAT, seat: SEAT, id: ID, before: ID.optional() }).strict(),
  interrupt: z.object({ as: SEAT, seat: SEAT, reason: REASON.optional(), instruction: z.string().max(20_000).optional() }).strict(),
  decide: z.object({ as: SEAT, id: ID, decision: z.enum(["approve", "reject"]), hash: z.string().regex(/^[0-9a-f]{64}$/), reason: z.string().max(4000).optional() }).strict(),
  reload: z.object({ as: SEAT, seat: SEAT, reason: REASON.optional() }).strict(),
  update_check: z.object({ as: SEAT }).strict(),
} as const;

/** Replace the given filesystem paths in an error text and cap its length. */
export function scrubPaths(text: string, paths: string[]): string {
  let t = text;
  for (const p of paths) if (p && p.length > 1) t = t.split(p).join("<path>");
  return t.slice(0, 300);
}

export interface RpcServerOptions {
  ws: string;
  getConfig: () => MeshConfig | null;
  mirror: Mirror;
  log: LogFn;
}

export class RpcServer {
  constructor(private readonly o: RpcServerOptions) {}

  /** The request handler for one peer. */
  handlerFor(alias: string): (op: string, args: unknown) => Promise<unknown> {
    return async (op, args) => {
      const cfg = this.o.getConfig();
      const peer = cfg?.peers.find((p) => p.alias === alias);
      if (!cfg || !cfg.enabled || !peer) throw new MeshError("forbidden", "this workspace no longer accepts requests from you");
      try {
        return this.dispatch(cfg, peer, op, args);
      } catch (e) {
        throw this.translate(e);
      }
    };
  }

  private translate(e: unknown): unknown {
    if (e instanceof MeshError) return e;
    if (e instanceof z.ZodError) return new MeshError("bad_request", "the arguments are invalid");
    if (e instanceof Error && !(e as NodeJS.ErrnoException).code) return new MeshError("failed", this.scrub(e.message));
    return e; // a system error: the Link logs it and sends a generic one
  }

  private scrub(text: string): string {
    return scrubPaths(text, [this.o.ws, os.homedir(), os.tmpdir()]);
  }

  private parse<K extends keyof typeof SCHEMAS>(op: K, args: unknown): z.infer<(typeof SCHEMAS)[K]> {
    const r = SCHEMAS[op].safeParse(args ?? {});
    if (!r.success) throw new MeshError("bad_request", `invalid arguments for ${op}`);
    return r.data as z.infer<(typeof SCHEMAS)[K]>;
  }

  /** The caller's own seat as a local proxy name. */
  private by(peer: MeshPeer, as: string): string {
    const n = proxyName(peer, as, BRIDGE_SEAT, this.o.ws, this.o.getConfig() ?? undefined);
    if (!n) throw new MeshError("bad_request", "that seat name cannot be used here");
    markProxySeat(this.o.ws, peer, n);
    return n;
  }

  /** A target seat of this workspace: a real local seat, never a proxy or a reserved one. */
  private target(cfg: MeshConfig, seat: string): string {
    if (seat === BRIDGE_SEAT || seat === "human" || resolveProxy(cfg, seat)) throw new MeshError("bad_request", "that is not a seat of this workspace");
    return seat;
  }

  /** A local seat name as the caller sees it. */
  private outName(cfg: MeshConfig, peer: MeshPeer, name: string): string {
    if (name === "human" || name === BRIDGE_SEAT) return `${cfg.alias}:${name}`;
    const r = resolveProxy(cfg, name);
    if (r) return r.peer.alias === peer.alias ? r.seat : `${r.peer.alias}:${r.seat}`;
    return `${cfg.alias}-${name}`;
  }

  private dispatch(cfg: MeshConfig, peer: MeshPeer, op: string, args: unknown): unknown {
    if (!(op in OP_CAP)) throw new MeshError("unknown_op", "unknown operation");
    if (op === "message") return this.o.mirror.handleInbound(peer, args);
    switch (op) {
      case "cancel": {
        const a = this.parse("cancel", args);
        const r = cancelRequest(this.o.ws, this.by(peer, a.as), a.id, a.reason ?? "cancelled by requester");
        return { cancelled: r.cancelled, ...(r.already ? { already: true } : {}) };
      }
      case "list_agents": {
        this.parse("list_agents", args);
        return {
          alias: cfg.alias,
          agents: listAgents(this.o.ws)
            .filter((a) => a.name !== "human" && a.name !== BRIDGE_SEAT && !resolveProxy(cfg, a.name))
            .map((a) => ({
              name: `${cfg.alias}-${a.name}`,
              lastSeen: a.lastSeen,
              alive: !!a.alive,
              stale: !!a.stale,
              ...(a.host ? { host: a.host } : {}),
              ...(a.product ? { product: a.product } : {}),
              ...(a.ide ? { ide: a.ide } : {}),
              ...(a.llm ? { llm: a.llm } : {}),
              ...(a.inbox ? { inbox: a.inbox } : {}),
              ...(a.doorbell ? { doorbell: a.doorbell } : {}),
              ...(a.inflight ? { inflight: { requestId: a.inflight.requestId, ...(a.inflight.ageMinutes !== undefined ? { ageMinutes: a.inflight.ageMinutes } : {}) } } : {}),
            })),
        };
      }
      case "status": {
        this.parse("status", args);
        const s = bridgeStatus(this.o.ws);
        const { workspace: _workspace, ...rest } = s;
        void _workspace;
        return {
          ...rest,
          alias: cfg.alias,
          seats: s.seats.filter((x) => x.name !== "human" && x.name !== BRIDGE_SEAT && !resolveProxy(cfg, x.name)).map((x) => ({ ...x, name: `${cfg.alias}-${x.name}` })),
          policy: { ...(s.policy.lead ? { lead: this.outName(cfg, peer, s.policy.lead) } : {}), ...(s.policy.commandsHash ? { commandsHash: s.policy.commandsHash } : {}) },
        };
      }
      case "transcript": {
        const a = this.parse("transcript", args);
        const limit = a.limit ?? 50;
        const mine = (n: string) => resolveProxy(cfg, n)?.peer.alias === peer.alias;
        const all = allMessages(this.o.ws).filter((m) => mine(m.from) || mine(m.to) || m.via === `mesh:${peer.alias}`);
        return { messages: all.slice(Math.max(0, all.length - limit)).map((m) => this.outMessage(cfg, peer, m)) };
      }
      case "queue": {
        const a = this.parse("queue", args);
        const seat = this.target(cfg, a.seat);
        return { queue: listQueue(this.o.ws, this.by(peer, a.as), seat).map((q) => ({ ...q, from: this.outName(cfg, peer, q.from), to: this.outName(cfg, peer, q.to) })) };
      }
      case "queue_drop": {
        const a = this.parse("queue_drop", args);
        const r = dropQueued(this.o.ws, this.by(peer, a.as), this.target(cfg, a.seat), a.id, a.reason ?? "dropped from the queue");
        return { dropped: r.dropped, ...(r.already ? { already: true } : {}) };
      }
      case "queue_reorder": {
        const a = this.parse("queue_reorder", args);
        const r = reorderQueue(this.o.ws, this.by(peer, a.as), this.target(cfg, a.seat), a.id, a.before);
        return { reordered: r.reordered, queue: r.queue };
      }
      case "interrupt": {
        const a = this.parse("interrupt", args);
        const r = interruptSeat(this.o.ws, this.by(peer, a.as), this.target(cfg, a.seat), a.reason ?? "interrupted", a.instruction ?? "");
        return { applied: r.applied, queued: r.queued, ...(r.instructionId ? { instructionId: r.instructionId } : {}) };
      }
      case "decide": {
        const a = this.parse("decide", args);
        const r = decideApproval(this.o.ws, this.by(peer, a.as), a.id, a.decision, a.hash, a.reason ?? "");
        return { applied: r.applied, result: r.result };
      }
      case "reload": {
        const a = this.parse("reload", args);
        const r = reloadSeat(this.o.ws, this.by(peer, a.as), this.target(cfg, a.seat), a.reason ?? "reload requested over the bridge");
        return { applied: r.applied };
      }
      case "update_check": {
        const a = this.parse("update_check", args);
        const r = requestUpdateCheck(this.o.ws, this.by(peer, a.as));
        return { requested: r.requested, ...(r.note ? { note: r.note } : {}) };
      }
      default:
        throw new MeshError("unknown_op", "unknown operation");
    }
  }

  private outMessage(cfg: MeshConfig, peer: MeshPeer, m: Message): Record<string, unknown> {
    return {
      id: m.id,
      ts: m.ts,
      from: this.outName(cfg, peer, m.from),
      to: m.to === "*" ? "*" : this.outName(cfg, peer, m.to),
      ...(m.subject ? { subject: m.subject } : {}),
      body: m.body,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...(m.cancelled ? { cancelled: true } : {}),
      ...(m.refusal ? { refusal: true } : {}),
    };
  }
}
