/**
 * server/src/mesh/transport-wan.ts
 *
 * Peer to peer over the public internet with no server of ours: Hyperswarm
 * (hole-punching over the HyperDHT, MIT licensed, run by public volunteers).
 * Each paired peer has a private topic derived with HKDF from the 256-bit secret
 * the two owners share since pairing, so nobody else can find the pair on the
 * DHT. Whoever finds us still has to pass the post-quantum TLS channel and the
 * pinned-key identity handshake; the DHT only introduces, it never vouches.
 *
 * Hyperswarm streams are not Node streams, so they go through toNodeDuplex before
 * TLS (a raw stream stalls TLS after the first flight; found in the spike).
 *
 * The package is an optional dependency, loaded only here and only when the WAN is
 * on, so a LAN-only install never needs it.
 */
import * as crypto from "node:crypto";
import type { MeshPeer } from "./config.js";
import { toNodeDuplex } from "./channel.js";
import type { PeerState, RawConn, Transport } from "./transport.js";
import type { LogFn } from "./protocol.js";

export function topicFor(pairingSecret: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(pairingSecret, "base64"), Buffer.alloc(0), "agent-bridge wan topic v1", 32));
}

/** The throwaway topic an invite listens on until it is accepted. */
export function inviteTopic(inviteId: string, inviteSecret: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(inviteSecret, "base64"), Buffer.from(inviteId, "utf8"), "agent-bridge wan invite topic v1", 32));
}

interface SwarmLike {
  on(ev: "connection", fn: (stream: any, info: { client: boolean; publicKey?: Buffer }) => void): unknown;
  join(topic: Buffer, opts: { server: boolean; client: boolean }): { flushed(): Promise<void> };
  leave(topic: Buffer): Promise<void>;
  flush(): Promise<void>;
  destroy(): Promise<void>;
}

export type SwarmFactory = (bootstrap: string[]) => Promise<SwarmLike>;

async function defaultSwarm(bootstrap: string[]): Promise<SwarmLike> {
  const name = "hyperswarm"; // a variable specifier: optional dependency, no bundled types
  let mod: { default: new (o: object) => SwarmLike };
  try {
    mod = await import(name);
  } catch {
    throw new Error("the WAN transport needs the hyperswarm package (an optional dependency); run `npm install` in agent-bridge/server, or set mesh.wan.enabled to false");
  }
  return new mod.default(bootstrap.length > 0 ? { bootstrap } : {});
}

export class WanTransport implements Transport {
  readonly name = "wan" as const;
  private swarm: SwarmLike | null = null;
  private joined = new Map<string, Buffer>(); // hex topic -> topic
  private onConn: ((c: RawConn) => void) | null = null;
  private stopped = false;

  constructor(private readonly opts: { bootstrap: string[]; log: LogFn; swarm?: SwarmFactory }) {}

  async start(onConn: (c: RawConn) => void): Promise<void> {
    this.onConn = onConn;
    this.swarm = await (this.opts.swarm ?? defaultSwarm)(this.opts.bootstrap);
    this.swarm.on("connection", (stream, info) => {
      stream.on?.("error", () => {}); // the Duplex adapter reports it; never an unhandled event
      this.onConn?.({ duplex: toNodeDuplex(stream), initiator: !!info.client, via: "wan", remote: info.publicKey?.toString("hex").slice(0, 12) });
    });
    this.opts.log("info", "wan.started", { bootstrap: this.opts.bootstrap.length > 0 ? this.opts.bootstrap : "public" });
  }

  setPeers(peers: MeshPeer[], _state: PeerState): void {
    const want = new Map(peers.map((p) => [topicFor(p.pairingSecret).toString("hex"), topicFor(p.pairingSecret)]));
    for (const [hex, topic] of want) {
      if (this.joined.has(hex)) continue;
      this.joined.set(hex, topic);
      this.swarm?.join(topic, { server: true, client: true });
    }
    for (const [hex, topic] of [...this.joined]) {
      if (want.has(hex)) continue;
      this.joined.delete(hex);
      void this.swarm?.leave(topic).catch(() => {});
    }
  }

  /** Join one topic only (used while an invite waits). Returns a function that leaves it. */
  async joinTemporary(topic: Buffer, role: "server" | "client"): Promise<() => Promise<void>> {
    if (!this.swarm) throw new Error("WAN transport is not started");
    const d = this.swarm.join(topic, { server: role === "server", client: role === "client" });
    await d.flushed();
    return async () => {
      await this.swarm?.leave(topic).catch(() => {});
    };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const s = this.swarm;
    this.swarm = null;
    await s?.destroy().catch(() => {});
  }

  describe(): Record<string, unknown> {
    return { topics: this.joined.size, running: !!this.swarm };
  }
}
