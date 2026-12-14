/**
 * server/src/mesh/transport.ts
 *
 * What the mesh needs from a network path, nothing more. A transport hands the
 * connection manager raw byte streams; the manager runs the post-quantum TLS
 * channel and the identity handshake over them. A transport never decides who is
 * trusted.
 */
import type { Duplex } from "node:stream";
import type { MeshPeer } from "./config.js";

export interface RawConn {
  duplex: Duplex;
  /** True when this side dialled. */
  initiator: boolean;
  via: "lan" | "wan";
  /** For logs only. */
  remote?: string;
}

export interface PeerState {
  connected(alias: string): boolean;
  anyDisconnected(): boolean;
}

export interface Transport {
  readonly name: "lan" | "wan";
  start(onConn: (c: RawConn) => void): Promise<void>;
  /** The paired peers changed (or this is the first list). Join, leave and dial as needed. */
  setPeers(peers: MeshPeer[], state: PeerState): void;
  stop(): Promise<void>;
  describe(): Record<string, unknown>;
}
