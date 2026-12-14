/**
 * server/src/mesh/broker.ts
 *
 * The gateway's side of client.ts: pick up request files local tools leave in
 * mesh/rpc/, run each over the right peer link, write the answer file, and sweep
 * leftovers. `message` is deliberately not brokered: messages travel only through
 * the Mirror, which keeps ids, order, de-duplication and loop prevention.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { ALIAS_RE, writePrivate } from "./config.js";
import { rpcDir } from "./client.js";
import { MeshError, type Link, type LogFn } from "./protocol.js";
import { OP_CAP } from "./rpc.js";

const reqSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    alias: z.string().regex(ALIAS_RE),
    op: z.string().refine((op) => op in OP_CAP && op !== "message", "unknown operation"),
    args: z.unknown(),
    timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    at: z.number().optional(),
  })
  .strict();

const STALE_MS = 5 * 60_000;

export interface BrokerOptions {
  ws: string;
  getLink: (alias: string) => Link | undefined;
  log: LogFn;
  pollMs?: number;
}

export class Broker {
  private timers: NodeJS.Timeout[] = [];
  private watcher: fs.FSWatcher | null = null;
  private taken = new Set<string>();
  private stopped = false;

  constructor(private readonly o: BrokerOptions) {}

  start(): void {
    fs.mkdirSync(rpcDir(this.o.ws), { recursive: true, mode: 0o700 });
    try {
      this.watcher = fs.watch(rpcDir(this.o.ws), () => this.scan());
      this.watcher.on("error", () => {});
    } catch {
      /* the poll covers it */
    }
    this.timers.push(setInterval(() => this.scan(), this.o.pollMs ?? 100));
    this.timers.push(setInterval(() => this.sweep(), 60_000));
    for (const t of this.timers) t.unref?.();
    this.sweep();
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private scan(): void {
    if (this.stopped) return;
    let files: string[];
    try {
      files = fs.readdirSync(rpcDir(this.o.ws)).filter((f) => /^req-[A-Za-z0-9-]+\.json$/.test(f));
    } catch {
      return;
    }
    for (const f of files) {
      if (this.taken.has(f)) continue;
      this.taken.add(f);
      void this.handle(f);
    }
  }

  private async handle(file: string): Promise<void> {
    const full = path.join(rpcDir(this.o.ws), file);
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch {
      this.taken.delete(file);
      return; // half-written: the next scan sees it whole (writes are atomic, so this is rare)
    }
    try {
      fs.unlinkSync(full); // taken: nobody else will run it
    } catch {
      /* the client cleaned up first */
    }
    this.taken.delete(file);
    const id = file.slice("req-".length, -".json".length);
    const answer = (body: Record<string, unknown>) => {
      try {
        writePrivate(path.join(rpcDir(this.o.ws), `res-${id}.json`), JSON.stringify(body));
      } catch (e) {
        this.o.log("warn", "broker.answer_failed", { error: e instanceof Error ? e.message : String(e) });
      }
    };
    const parsed = reqSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== id) {
      answer({ ok: false, code: "bad_request", message: "the request is malformed" });
      return;
    }
    const req = parsed.data;
    const link = this.o.getLink(req.alias);
    if (!link || link.closed) {
      answer({ ok: false, code: "closed", message: `peer ${req.alias} is not connected right now` });
      return;
    }
    try {
      const result = await link.call(req.op, req.args ?? {}, req.timeoutMs ?? 30_000);
      answer({ ok: true, result });
      this.o.log("info", "broker.done", { peer: req.alias, op: req.op });
    } catch (e) {
      if (e instanceof MeshError) answer({ ok: false, code: e.code, message: e.message });
      else {
        this.o.log("warn", "broker.error", { peer: req.alias, op: req.op, error: e instanceof Error ? e.message : String(e) });
        answer({ ok: false, code: "failed", message: "the request failed" });
      }
    }
  }

  /** Remove request and answer files nobody collected. */
  private sweep(): void {
    const dir = rpcDir(this.o.ws);
    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - STALE_MS;
    for (const f of files) {
      if (!/^(req|res)-[A-Za-z0-9-]+\.json$/.test(f)) continue;
      try {
        const p = path.join(dir, f);
        if (fs.statSync(p).mtimeMs < cutoff) {
          fs.unlinkSync(p);
          this.taken.delete(f);
        }
      } catch {
        /* gone already */
      }
    }
  }
}
