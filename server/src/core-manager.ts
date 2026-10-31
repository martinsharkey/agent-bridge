// mcp-agent-bridge/src/core-manager.ts
//
// v0.7.0 Task 11 (#31): spawn, initialize and stop the swappable CORE child
// process (today's server, server/build/index.js) from an installed release
// folder. The front end (front.ts) owns the agent-side connection; this
// module owns the core-side Client connection, built with the SDK's own
// StdioClientTransport — no hand-written JSON-RPC framing.
//
// Grounding (vendored SDK docs at the installed 1.32.x, and the SDK's own
// dist sources, both read in full for the surface used here):
// - StdioClientTransport spawns the core and talks JSON-RPC over its
//   stdin/stdout; `connect() calls transport.start() automatically, spawning
//   the child process` — client.md:73-91.
// - Client.connect() performs the initialize handshake itself, then sends
//   notifications/initialized — dist/esm/client/index.js:274-313.
// - initialize replays use client.request({ method: "initialize" }) and the
//   notifications/initialized notification, mirroring Client.connect —
//   dist/esm/client/index.js:283-304.
// - listTools() reads the core's tool list — dist/esm/client/index.js:539.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import * as path from "node:path";
import { readFileSync } from "node:fs";

/** A started core: the SDK client towards it, and the tool list it serves. */
export interface CoreHandle {
  /** The SDK Client connected to the core child process. */
  client: Client;
  /** The core's tool names, from tools/list after initialize. */
  tools: string[];
  /** The release folder the core was started from. */
  releaseDir: string;
  /** Stop the core child process (idempotent). */
  stop(): Promise<void>;
}

/** The front end's own version, from server/package.json (never a literal). */
/**
 * The result schema for the initialize replay: request() validates the reply
 * with the SDK's safeParse (dist/esm/shared/protocol.js:724), which runs a
 * zod-v3 schema's own .safeParse (dist/esm/server/zod-compat.js:27-36) — a
 * passthrough object returns the reply verbatim. A plain { parse: v => v }
 * object is NOT a schema: safeParse crashes on it ("v3Schema.safeParse is
 * not a function").
 */
const anyResult = z.object({}).passthrough();

export function frontVersion(): string {
  try {
    return JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

/**
 * Spawn a core from `releaseDir` and initialize it with the agent's own
 * handshake parameters (replayed verbatim on a swap, so the new core sees
 * the same clientInfo/capabilities the agent sent). Resolves once the core
 * answers `initialize` and its tool list is known. Rejects when the core
 * fails to start or initialize — the caller keeps the previous core.
 *
 * @param releaseDir the release folder (holds server/build/index.js)
 * @param initParams the agent's original initialize params, verbatim
 * @param opts.env   extra env for the core child (defaults inherit)
 */
export async function spawnCore(
  releaseDir: string,
  initParams: object,
  opts: { env?: Record<string, string>; coreArgs?: string[] } = {},
): Promise<CoreHandle> {
  const script = path.join(releaseDir, "server", "build", "index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script, ...(opts.coreArgs ?? [])],
    stderr: "inherit",
    ...(opts.env ? { env: { ...opts.env } } : {}),
  });
  // #106: the core's seat comes from the AGENT's initialize, never the front's.
  // client.connect() performs its own initialize handshake with the Client's
  // clientInfo (dist/esm/client/index.js:274-313), and the core resolves the
  // seat in oninitialized from THAT handshake (index.ts) — a front named
  // "agent-bridge-front" there created a phantom seat and mis-attributed the
  // worker's reports. The Client therefore carries the agent's own clientInfo
  // (replayed verbatim), falling back to the front's name only before any
  // agent initialize has been seen (no messages flow until one has).
  const agentInfo = (initParams as { clientInfo?: { name: string; version?: string } } | null)?.clientInfo;
  const client = new Client(
    agentInfo && typeof agentInfo.name === "string" && agentInfo.name
      ? { name: agentInfo.name, version: agentInfo.version ?? frontVersion() }
      : { name: "agent-bridge-front", version: frontVersion() },
  );
  await client.connect(transport); // spawns the child and runs initialize
  // Replay the AGENT's initialize onto the core, so its seat resolution
  // (clientInfo-driven) behaves exactly as a direct connection would.
  await client.request(
    {
      method: "initialize",
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "agent-bridge-front", version: frontVersion() }, ...(initParams as object) },
    } as never,
    anyResult as never,
  );
  await client.notification({ method: "notifications/initialized" } as never);
  const listed = await client.listTools();
  const tools = (listed.tools ?? []).map((t: { name: string }) => t.name).sort();
  let stopped = false;
  return {
    client,
    tools,
    releaseDir,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      try { await client.close(); } catch { /* already gone */ }
    },
  };
}
