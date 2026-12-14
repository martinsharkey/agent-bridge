/**
 * server/src/mesh/client.ts
 *
 * How a local tool (the MCP server, the CLI) reaches a remote workspace: it does not
 * open a network connection itself. The mesh gateway (gateway.ts) holds the
 * authenticated links; a tool leaves a request file in <ws>/.agent-bridge/mesh/rpc/
 * and the gateway's broker (broker.ts) answers it. The files are owner-only.
 *
 * This module imports nothing network-related, so the MCP server and the CLI load
 * it without the optional Hyperswarm / mDNS packages.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPidAlive } from "../mailbox.js";
import { configFile, loadConfig, meshDir, resolveProxy, writePrivate } from "./config.js";
import { MeshError, type RpcCode } from "./errors.js";

export function rpcDir(ws: string): string {
  return path.join(meshDir(ws), "rpc");
}
export function gatewayFile(ws: string): string {
  return path.join(meshDir(ws), "gateway.json");
}

export interface GatewayInfo {
  pid: number;
  startedAt: string;
  /** Refreshed every few seconds while the gateway runs. */
  at: string;
  alias: string;
  links: Record<string, { state: string; via?: string }>;
  pending: Record<string, number>;
}

/** The running gateway's heartbeat, or null when none is running. */
export function gatewayRunning(ws: string, now = Date.now()): GatewayInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(gatewayFile(ws), "utf8")) as GatewayInfo;
    if (!isPidAlive(info.pid)) return null;
    if (now - Date.parse(info.at) > 30_000) return null;
    return info;
  } catch {
    return null;
  }
}

/** What `status` shows about the mesh: undefined for a workspace that never set it up. */
export function meshSummary(ws: string): { alias: string; enabled: boolean; gateway: "running" | "stopped"; peers: Array<{ alias: string; state: string }> } | undefined {
  if (!fs.existsSync(configFile(ws))) return undefined;
  const cfg = loadConfig(ws);
  if (!cfg) return undefined;
  const gw = gatewayRunning(ws);
  return {
    alias: cfg.alias,
    enabled: cfg.enabled,
    gateway: gw ? "running" : "stopped",
    peers: cfg.peers.map((p) => ({ alias: p.alias, state: gw?.links[p.alias]?.state ?? "offline" })),
  };
}

/** Which peer and remote seat a local seat name stands for; null for a plain local seat or when the mesh is off. */
export function meshRoute(ws: string, name: string): { alias: string; seat: string } | null {
  if (!fs.existsSync(configFile(ws))) return null;
  const cfg = loadConfig(ws);
  if (!cfg || !cfg.enabled) return null;
  const r = resolveProxy(cfg, name);
  return r ? { alias: r.peer.alias, seat: r.seat } : null;
}

/** A peer alias the owner has paired, or an error naming the known ones. */
export function requirePeer(ws: string, alias: string): string {
  const cfg = fs.existsSync(configFile(ws)) ? loadConfig(ws) : null;
  if (!cfg || !cfg.enabled) throw new Error("the mesh is not enabled in this workspace (agent-bridge mesh init)");
  if (!cfg.peers.some((p) => p.alias === alias)) {
    throw new Error(`no paired peer "${alias}"${cfg.peers.length ? ` (paired: ${cfg.peers.map((p) => p.alias).join(", ")})` : " (none paired yet)"}`);
  }
  return alias;
}

const POLL_MS = 40;

/**
 * Ask a paired peer to run `op` and return its result. Throws MeshError with the
 * remote's own refusal (forbidden, failed with a reason) or an Error when the
 * gateway or the peer cannot be reached.
 */
export async function meshCall(ws: string, alias: string, op: string, args: unknown, timeoutMs = 30_000): Promise<unknown> {
  requirePeer(ws, alias);
  if (!gatewayRunning(ws)) throw new Error("the mesh gateway is not running (start it with: agent-bridge mesh start)");
  const id = crypto.randomUUID();
  const req = path.join(rpcDir(ws), `req-${id}.json`);
  const res = path.join(rpcDir(ws), `res-${id}.json`);
  writePrivate(req, JSON.stringify({ id, alias, op, args: args ?? {}, timeoutMs, at: Date.now() }));
  const deadline = Date.now() + timeoutMs + 5_000;
  try {
    for (;;) {
      let raw: string | undefined;
      try {
        raw = fs.readFileSync(res, "utf8");
      } catch {
        /* not answered yet */
      }
      if (raw !== undefined) {
        const r = JSON.parse(raw) as { ok: boolean; result?: unknown; code?: RpcCode; message?: string };
        if (r.ok) return r.result;
        throw new MeshError(r.code ?? "failed", r.message ?? "the peer did not answer");
      }
      if (Date.now() > deadline) throw new MeshError("timeout", "the mesh gateway did not answer in time");
      if (!gatewayRunning(ws)) throw new Error("the mesh gateway stopped while the request was waiting");
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    for (const f of [req, res]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  }
}

/** Describe a remote call's failure for a tool's result, never throwing. */
export function describeMeshError(e: unknown): string {
  if (e instanceof MeshError) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}
