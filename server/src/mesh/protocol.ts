/**
 * server/src/mesh/protocol.ts
 *
 * What travels over an authenticated channel: signed request and response frames.
 *
 *   {t:"req", id, seq, ts, op, args, sig}
 *   {t:"res", id, seq, ts, ok, result|error, sig}
 *
 * Every frame is signed (hybrid ML-DSA-65 + Ed25519) over its own canonical JSON
 * plus the session id `sid`, which is derived from the TLS exporter. So a frame
 * cannot be lifted into another session, cannot be reordered (each direction's
 * `seq` must be exactly the previous plus one) and leaves a verifiable record of
 * who asked for what. TLS already gives integrity; the signatures are the audit
 * and non-repudiation layer, and a second barrier should TLS ever be weakened.
 *
 * A request is dispatched only when the receiving workspace's capability list for
 * this peer allows `op` (default deny), and the arguments are validated by the
 * handler. Abuse is bounded: frame size (channel.ts), a request rate, and a cap on
 * requests in flight.
 */
import * as crypto from "node:crypto";
import { z } from "zod";
import type { AuthedSession, FrameConn } from "./channel.js";
import { MAX_FRAME_BYTES } from "./channel.js";
import { canonicalJson, verifyHybrid, type HybridSignature, type Identity } from "./identity.js";
import type { MeshPeer } from "./config.js";

import { MeshError, type RpcCode } from "./errors.js";
export { MeshError, type RpcCode };

export type LogFn = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;

const sigSchema = z.object({ mldsa: z.string().max(8000), ed25519: z.string().max(200) }).strict();
const idSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const head = { id: idSchema, seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), ts: z.number().int().min(0), sig: sigSchema };
const reqSchema = z.object({ t: z.literal("req"), ...head, op: z.string().min(1).max(40).regex(/^[a-z_]+$/), args: z.unknown() }).strict();
const resSchema = z.object({
  t: z.literal("res"),
  ...head,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string().max(20), message: z.string().max(500) }).strict().optional(),
}).strict();
const frameSchema = z.discriminatedUnion("t", [reqSchema, resSchema]);

const MAX_SKEW_MS = 15 * 60_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export interface LinkOptions {
  session: AuthedSession;
  identity: Identity;
  /** The live check of this peer's capabilities for `op`. Called on every request. */
  allow: (op: string) => boolean;
  /** Runs a permitted, parsed request. Throw MeshError for an error the caller may see. */
  handle: (op: string, args: unknown) => Promise<unknown>;
  log?: LogFn;
  now?: () => number;
  maxInFlight?: number;
  /** Requests per second the peer may send, sustained. Burst is twice this. */
  ratePerSec?: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class Link {
  readonly peer: MeshPeer;
  private readonly conn: FrameConn;
  private readonly sid: string;
  private readonly identity: Identity;
  private readonly now: () => number;
  private readonly log: LogFn;
  private readonly maxInFlight: number;
  private readonly rate: number;
  private sendSeq = 0;
  private recvSeq = 0;
  private inFlight = 0;
  private tokens: number;
  private tokenAt: number;
  private pending = new Map<string, Pending>();
  private closeHandlers: Array<() => void> = [];
  private isClosed = false;

  constructor(private readonly opts: LinkOptions) {
    this.peer = opts.session.peer;
    this.conn = opts.session.conn;
    this.sid = opts.session.sid;
    this.identity = opts.identity;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.maxInFlight = opts.maxInFlight ?? 32;
    this.rate = opts.ratePerSec ?? 50;
    this.tokens = this.rate * 2;
    this.tokenAt = this.now();
    this.conn.setHandler((f) => {
      // One bad frame closes this link only; it must never escape as an unhandled rejection.
      this.onFrame(f).catch((e) => this.violation("frame could not be processed", { error: e instanceof Error ? e.message : String(e) }));
    });
    this.conn.onClose(() => this.teardown("connection closed"));
  }

  get closed(): boolean {
    return this.isClosed;
  }
  onClose(fn: () => void): void {
    if (this.isClosed) fn();
    else this.closeHandlers.push(fn);
  }
  close(reason = "closed locally"): void {
    this.conn.close();
    this.teardown(reason);
  }

  private teardown(reason: string): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new MeshError("closed", "the link closed"));
    }
    this.pending.clear();
    this.log("info", "link.closed", { peer: this.peer.alias, reason });
    for (const h of this.closeHandlers) {
      try {
        h();
      } catch {
        /* ignore */
      }
    }
  }

  // --- sending ---------------------------------------------------------------

  private signed(body: Record<string, unknown>): Record<string, unknown> {
    // The sequence number is only consumed by a frame that can actually be sent: the receiver
    // requires every number in order, so one oversized frame must not leave a gap.
    const seq = this.sendSeq + 1;
    const frame = { ...body, seq, ts: this.now() };
    const sig = this.identity.sign("frame", Buffer.from(canonicalJson({ sid: this.sid, ...frame }), "utf8"));
    const signed = { ...frame, sig };
    if (Buffer.byteLength(JSON.stringify(signed), "utf8") > MAX_FRAME_BYTES) throw new MeshError("bad_request", "the message is too large to send over the mesh");
    this.sendSeq = seq;
    return signed;
  }

  /** Ask the peer to run `op`. Rejects with a MeshError on refusal, failure, timeout or close. */
  call(op: string, args: unknown, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<unknown> {
    if (this.isClosed) return Promise.reject(new MeshError("closed", "the link is closed"));
    const id = crypto.randomBytes(12).toString("base64url");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MeshError("timeout", `no answer to ${op} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.conn.send(this.signed({ t: "req", id, op, args: args ?? null }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private reply(id: string, outcome: { ok: true; result: unknown } | { ok: false; code: RpcCode; message: string }): void {
    try {
      if (outcome.ok) this.conn.send(this.signed({ t: "res", id, ok: true, result: outcome.result ?? null }));
      else this.conn.send(this.signed({ t: "res", id, ok: false, error: { code: outcome.code, message: outcome.message.slice(0, 500) } }));
    } catch (e) {
      if (outcome.ok && e instanceof MeshError && e.code === "bad_request") {
        // The result does not fit in a frame: say so, so the caller does not wait for its timeout.
        this.reply(id, { ok: false, code: "failed", message: "the result is too large to return" });
      }
      /* otherwise the link is going down; the caller's timeout covers it */
    }
  }

  // --- receiving -------------------------------------------------------------

  private violation(why: string, extra: Record<string, unknown> = {}): void {
    this.log("warn", "link.violation", { peer: this.peer.alias, why, ...extra });
    this.close(`protocol violation: ${why}`);
  }

  private async onFrame(raw: unknown): Promise<void> {
    if (this.isClosed) return;
    const parsed = frameSchema.safeParse(raw);
    if (!parsed.success) return this.violation("malformed frame");
    const f = parsed.data;
    if (f.seq !== this.recvSeq + 1) return this.violation("out of sequence frame", { expected: this.recvSeq + 1, got: f.seq });
    if (Math.abs(this.now() - f.ts) > MAX_SKEW_MS) return this.violation("frame time is more than 15 minutes from this machine's clock");
    const { sig, ...unsigned } = f as typeof f & { sig: HybridSignature };
    if (!verifyHybrid(this.peer.publicKey, "frame", Buffer.from(canonicalJson({ sid: this.sid, ...unsigned }), "utf8"), sig)) return this.violation("signature did not verify");
    this.recvSeq = f.seq;

    if (f.t === "res") {
      const p = this.pending.get(f.id);
      if (!p) return this.violation("response to a request never made");
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      if (f.ok) p.resolve(f.result ?? null);
      else p.reject(new MeshError((f.error?.code as RpcCode) ?? "failed", f.error?.message ?? "failed"));
      return;
    }

    // A request.
    const t = this.now();
    this.tokens = Math.min(this.rate * 2, this.tokens + ((t - this.tokenAt) / 1000) * this.rate);
    this.tokenAt = t;
    if (this.tokens < 1) {
      this.log("warn", "rpc.rate_limited", { peer: this.peer.alias, op: f.op });
      return this.reply(f.id, { ok: false, code: "busy", message: "too many requests" });
    }
    this.tokens -= 1;
    if (this.inFlight >= this.maxInFlight) return this.reply(f.id, { ok: false, code: "busy", message: "too many requests in flight" });
    if (!this.opts.allow(f.op)) {
      this.log("warn", "rpc.forbidden", { peer: this.peer.alias, op: f.op });
      return this.reply(f.id, { ok: false, code: "forbidden", message: `this workspace does not allow ${f.op} from you` });
    }
    this.inFlight++;
    this.log("info", "rpc.request", { peer: this.peer.alias, op: f.op, id: f.id });
    try {
      const result = await this.opts.handle(f.op, f.args);
      this.reply(f.id, { ok: true, result });
      this.log("info", "rpc.done", { peer: this.peer.alias, op: f.op, id: f.id, ok: true });
    } catch (e) {
      if (e instanceof MeshError) {
        this.reply(f.id, { ok: false, code: e.code, message: e.message });
        this.log("info", "rpc.done", { peer: this.peer.alias, op: f.op, id: f.id, ok: false, code: e.code });
      } else {
        // Details stay in this workspace's log; the caller learns only that it failed.
        this.reply(f.id, { ok: false, code: "failed", message: "the request failed" });
        this.log("error", "rpc.error", { peer: this.peer.alias, op: f.op, id: f.id, error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      this.inFlight--;
    }
  }
}
