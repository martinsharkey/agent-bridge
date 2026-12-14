/**
 * server/src/mesh/pairflow.ts
 *
 * The two owner-facing halves of pairing, over real networks:
 *
 *   startInvite   listens for the accepter on this machine's private addresses
 *                 (an ephemeral port, put in the invite as a hint) and on a
 *                 throwaway WAN topic derived from the invite secret, so the
 *                 other owner can be on the same LAN or anywhere on the internet.
 *   runAccept     dials the hints and joins that topic, and the first path that
 *                 completes the cryptographic pairing wins.
 *
 * The cryptography and the short-code check are in pairing.ts; nothing here decides
 * trust. A pairing only ends with both owners confirming the same code.
 */
import * as net from "node:net";
import { loadConfig, updateConfig, isLanHost, type MeshPeer } from "./config.js";
import { openChannel } from "./channel.js";
import { assertPostQuantum, loadIdentity } from "./identity.js";
import { INVITE_TTL_MS, InviteSession, acceptInvite, createInvite, decodeInvite, encodeInvite, type Invite, type PairingContext } from "./pairing.js";
import type { LogFn } from "./protocol.js";
import { privateAddresses } from "./transport-lan.js";
import { WanTransport, inviteTopic, type SwarmFactory } from "./transport-wan.js";
import type { RawConn } from "./transport.js";

export interface PairIO {
  /** Show the code; resolve true only when the owner says the other screen matches. */
  confirm: (sas: string, other: { alias: string; fingerprint: string }) => Promise<boolean>;
  say: (line: string) => void;
}

export interface PairNet {
  /** Private addresses to listen on (inviter). Default: this machine's. */
  addresses?: () => Array<{ address: string }>;
  /** Also listen on loopback (two workspaces on one machine; tests). */
  loopback?: boolean;
  /** `false` keeps pairing off the internet. Default: follow the workspace's wan.enabled. */
  wan?: boolean;
  swarm?: SwarmFactory;
  log?: LogFn;
}

const quiet: LogFn = () => {};

export interface RunningInvite {
  code: string;
  invite: Invite;
  /** Resolves with the new peer, rejects when the invite expires, is spent, or is cancelled. */
  done: Promise<MeshPeer>;
  cancel(): Promise<void>;
}

export async function startInvite(ws: string, io: PairIO, opts: { ttlMs?: number; caps?: string[] } & PairNet = {}): Promise<RunningInvite> {
  assertPostQuantum();
  const cfg = loadConfig(ws);
  if (!cfg) throw new Error("this workspace has no mesh config; run `agent-bridge mesh init` first");
  const identity = loadIdentity(ws);
  const log = opts.log ?? quiet;

  // Listen on the private addresses, one shared ephemeral port.
  const hosts = (opts.addresses ? opts.addresses() : privateAddresses()).map((a) => a.address);
  if (opts.loopback) hosts.push("127.0.0.1");
  const servers: net.Server[] = [];
  const hints: Invite["hints"] = [];
  let port = 0;
  for (const host of hosts) {
    try {
      const srv = net.createServer((sock) => {
        const remote = (sock.remoteAddress ?? "").replace(/^::ffff:/, "");
        if (!isLanHost(remote)) return void sock.destroy();
        sock.on("error", () => {});
        void handle({ duplex: sock, initiator: false, via: "lan", remote });
      });
      srv.maxConnections = 4;
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(port, host, () => resolve());
      });
      srv.on("error", () => {});
      port = (srv.address() as net.AddressInfo).port;
      servers.push(srv);
      hints.push({ host, port });
    } catch (e) {
      log("warn", "invite.bind_failed", { host, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const invite = createInvite({ identity, alias: cfg.alias }, { ttlMs: opts.ttlMs ?? INVITE_TTL_MS, hints });
  const ctx: PairingContext = { ws, identity, alias: cfg.alias, confirm: io.confirm, ...(opts.caps ? { caps: opts.caps } : {}) };
  const session = new InviteSession(invite, ctx);

  let settle!: { resolve: (p: MeshPeer) => void; reject: (e: Error) => void };
  const done = new Promise<MeshPeer>((resolve, reject) => (settle = { resolve, reject }));
  done.catch(() => {});
  let wan: WanTransport | null = null;
  let leaveTopic: (() => Promise<void>) | null = null;
  let busy = false;
  let closed = false;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    for (const s of servers) s.close();
    await leaveTopic?.().catch(() => {});
    await wan?.stop().catch(() => {});
  };

  async function handle(raw: RawConn): Promise<void> {
    if (closed || busy || session.dead) return void raw.duplex.destroy();
    busy = true;
    try {
      const ch = await openChannel(raw.duplex, false);
      const peer = await session.run(ch);
      setTimeout(() => ch.conn.close(), 300).unref?.();
      settle.resolve(peer);
      await cleanup();
    } catch (e) {
      io.say(`a pairing attempt failed: ${e instanceof Error ? e.message : String(e)}`);
      log("warn", "invite.attempt_failed", { via: raw.via, reason: e instanceof Error ? e.message : String(e) });
      if (session.dead) {
        settle.reject(new Error(session.done ? "invite already used" : "too many failed attempts; the invite is cancelled"));
        await cleanup();
      }
    } finally {
      busy = false;
    }
  }

  const expiry = setTimeout(() => {
    settle.reject(new Error("the invite expired before it was accepted"));
    void cleanup();
  }, Math.max(1000, invite.exp - Date.now()));
  expiry.unref?.();

  if (opts.wan !== false && cfg.wan.enabled) {
    try {
      wan = new WanTransport({ bootstrap: cfg.wan.bootstrap, log, ...(opts.swarm ? { swarm: opts.swarm } : {}) });
      await wan.start((raw) => void handle(raw));
      leaveTopic = await wan.joinTemporary(inviteTopic(invite.id, invite.secret), "server");
    } catch (e) {
      io.say(`internet pairing is unavailable (${e instanceof Error ? e.message : String(e)}); the invite works on this network only`);
      await wan?.stop().catch(() => {});
      wan = null;
    }
  }
  if (servers.length === 0 && !wan) {
    await cleanup();
    throw new Error("nothing to listen on: no private network address and no internet pairing");
  }
  return {
    code: encodeInvite(invite),
    invite,
    done,
    cancel: async () => {
      settle.reject(new Error("the invite was cancelled"));
      await cleanup();
    },
  };
}

const DEFINITIVE = /not confirmed|expired|is not the one|also called|already paired|invite secret|signature did not verify|no longer valid|not this invite/;

/** Accept an invite: try its LAN hints and the WAN topic, first to finish wins. */
export async function runAccept(ws: string, code: string, io: PairIO, opts: { caps?: string[]; timeoutMs?: number } & PairNet = {}): Promise<MeshPeer> {
  assertPostQuantum();
  const invite = decodeInvite(code);
  if (Date.now() > invite.exp) throw new Error("that invite has expired; ask the other owner for a new one");
  const cfg = loadConfig(ws);
  if (!cfg) throw new Error("this workspace has no mesh config; run `agent-bridge mesh init` first");
  const identity = loadIdentity(ws);
  const log = opts.log ?? quiet;
  const ctx: PairingContext = { ws, identity, alias: cfg.alias, confirm: io.confirm, ...(opts.caps ? { caps: opts.caps } : {}) };

  return new Promise<MeshPeer>((resolve, reject) => {
    let finished = false;
    let busy = false;
    let wan: WanTransport | null = null;
    let leave: (() => Promise<void>) | null = null;
    const timers: NodeJS.Timeout[] = [];
    let lastError = "";

    const finish = async (err: Error | null, peer?: MeshPeer, via?: { host: string; port: number }) => {
      if (finished) return;
      finished = true;
      for (const t of timers) clearTimeout(t), clearInterval(t);
      await leave?.().catch(() => {});
      await wan?.stop().catch(() => {});
      if (err) return reject(err);
      if (peer && via) {
        try {
          updateConfig(ws, (c) => ({ ...c, peers: c.peers.map((p) => (p.alias === peer.alias ? { ...p, lan: via } : p)) }));
        } catch {
          /* the hint is an optimisation only */
        }
      }
      resolve(peer!);
    };

    const attempt = async (raw: RawConn, hint?: { host: string; port: number }) => {
      if (finished || busy) return void raw.duplex.destroy();
      busy = true;
      try {
        const ch = await openChannel(raw.duplex, true);
        const peer = await acceptInvite(ch, ctx, invite);
        setTimeout(() => ch.conn.close(), 300).unref?.();
        await finish(null, peer, hint);
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        log("debug", "accept.attempt_failed", { via: raw.via, reason: lastError });
        if (DEFINITIVE.test(lastError)) await finish(new Error(lastError));
      } finally {
        busy = false;
      }
    };

    const dialHints = () => {
      if (busy || finished) return;
      for (const h of invite.hints) {
        if (!isLanHost(h.host) || h.port < 1 || h.port > 65535) continue;
        const sock = net.connect({ host: h.host, port: h.port });
        sock.setTimeout(3000);
        sock.once("connect", () => {
          sock.setTimeout(0);
          sock.on("error", () => {});
          void attempt({ duplex: sock, initiator: true, via: "lan", remote: h.host }, h);
        });
        sock.once("timeout", () => sock.destroy());
        sock.once("error", () => sock.destroy());
      }
    };

    timers.push(setTimeout(() => void finish(new Error(`could not reach the other workspace${lastError ? ` (last problem: ${lastError})` : ""}. Is its \`agent-bridge mesh invite\` still running?`)), opts.timeoutMs ?? 120_000));
    dialHints();
    timers.push(setInterval(dialHints, 5000));

    if (opts.wan !== false && cfg.wan.enabled) {
      void (async () => {
        try {
          wan = new WanTransport({ bootstrap: cfg.wan.bootstrap, log, ...(opts.swarm ? { swarm: opts.swarm } : {}) });
          await wan.start((raw) => void attempt(raw));
          leave = await wan.joinTemporary(inviteTopic(invite.id, invite.secret), "client");
        } catch (e) {
          io.say(`internet pairing is unavailable (${e instanceof Error ? e.message : String(e)}); trying this network only`);
          await wan?.stop().catch(() => {});
          wan = null;
        }
      })();
    }
  });
}
