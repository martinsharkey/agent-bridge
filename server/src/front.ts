// mcp-agent-bridge/src/front.ts
//
// v0.7.0 Task 11 (#31): the fixed MCP FRONT END. Every MCP config points
// here; it owns the agent's stdio connection (StdioServerTransport in
// production; any Transport in tests) and forwards JSON-RPC both ways to a
// swappable CORE child process started from the workspace runtime's release
// folder by core-manager.ts. On a new release the front starts a new core,
// replays the agent's initialize, routes NEW requests to the new core, lets
// in-flight requests finish on the core that received them (capped by
// drainMs), then stops the old core. The agent-side transport never closes.
//
// Grounding (vendored SDK docs at the installed 1.32.x):
// - StdioServerTransport / Server.setRequestHandler — docs/server.md; the
//   low-level Server (not McpServer) is used so EVERY method forwards
//   verbatim rather than being re-registered tool by tool.
// - Protocol.fallbackRequestHandler / fallbackNotificationHandler — the
//   SDK's own hook for methods with no registered handler
//   (dist/esm/shared/protocol.d.ts:261,265; dispatched at
//   dist/esm/shared/protocol.js:278,289). This is the SDK's extension
//   point for a proxy: no hand-rolled JSON-RPC framing anywhere.
// - notifications/tools/list_changed on a changed tool list, and the
//   initialize handshake shape — protocol.md:153-169.
// - Client.request()/notification() forward arbitrary methods verbatim —
//   dist/esm/shared/protocol.d.ts:207-213.
//
// Raw-result forwarding (why the passthrough schemas below): request()
// validates every reply with safeParse(resultSchema, response.result)
// (dist/esm/shared/protocol.js:724), and safeParse treats any schema
// without _zod as a zod-v3 schema and calls its .safeParse method
// (dist/esm/server/zod-compat.js:27-36) — so a plain object like
// { parse: v => v } CRASHES it ("v3Schema.safeParse is not a function"),
// and zod v4mini strips unknown keys. A zod/v3 z.object({}).passthrough()
// parses any object and returns it verbatim (safeParse({unknown keys})
// keeps them — probed, tmp/probe-zod4.mjs), which is the verbatim
// pass-through the proxy needs, through the SDK's own validation path.
// A reply path with no schema to validate is also safe: _onrequest sends
// the handler's return value as the JSON-RPC result unchanged
// (dist/esm/shared/protocol.js:395-416).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InitializeRequestSchema, InitializedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod/v3";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnCore, frontVersion, type CoreHandle } from "./core-manager.js";
// The SDK-free helpers (newest release, state file) live in their own module
// so doctor can import them without dragging the MCP SDK in.
export { newestRuntimeRelease, cmpVersions, frontStateFile, writeFrontState, readFrontState, type FrontState } from "./front-state.js";
import { newestRuntimeRelease, cmpVersions, writeFrontState } from "./front-state.js";
import type { FrontState } from "./front-state.js";

/** Default drain cap for the old core after a swap (plan: 300,000 ms, configurable). */
export const DEFAULT_DRAIN_MS = 300_000;

// #146: the SDK's own request timeout rules, used instead of any hand-rolled
// timer. Client.request() takes RequestOptions (dist/esm/shared/protocol.d.ts:61-98):
// timeout (ms; "If not specified, DEFAULT_REQUEST_TIMEOUT_MSEC will be used"),
// resetTimeoutOnProgress, maxTotalTimeout and signal. The default is 60,000 ms
// (dist/esm/shared/protocol.js:8, applied at protocol.js:740:
// "const timeout = options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC"), which
// killed wait_for_messages (up to 3,600 s) and long ask calls at 60 s with
// -32001. The front therefore passes an explicit timeout derived from the
// tool's own limit, and forwards the abort signal it was given.

/** #146: extra head-room over a tool's own timeout, so the core's own
 * timeout wins and answers (e.g. ask returning {sent, reply: null}) before
 * the front's forwarding timeout fires. */
export const FORWARD_TIMEOUT_MARGIN_MS = 5_000;

/** #146: the core's own default wait for wait_for_messages/ask when the
 * caller omits timeoutSeconds (index.ts: 300 s, MAX_WAIT_S 3,600 s). The
 * front must cover that, not the SDK's 60 s. */
const CORE_DEFAULT_WAIT_S = 300;

/** #146 review: the core refuses a timeoutSeconds above MAX_WAIT_S
 * (index.ts:175, 3,600 s) through its own input schema. The front caps at the
 * same value so an out-of-range argument reaches the core and gets its
 * validation error, instead of overflowing Node's timer (> 2^31-1 ms fires at
 * once) and surfacing as a front timeout. */
export const CORE_MAX_WAIT_S = 3600;

/** #146: the tools whose arguments carry a timeoutSeconds the core honours. */
const WAIT_TOOLS = new Set(["wait_for_messages", "ask"]);

/** #146: a sane default for every forwarded call that is not a wait tool:
 * above the SDK's 60,000 ms so an ordinary slow tool is not cut short, and
 * far below the front's own drain cap. */
export const FORWARD_DEFAULT_TIMEOUT_MS = 120_000;

/**
 * #146: the RequestOptions.timeout (ms) the front passes for a forwarded
 * request: the tool's own timeoutSeconds (defaulting to the core's 300 s)
 * plus FORWARD_TIMEOUT_MARGIN_MS for wait_for_messages/ask; a fixed sane
 * default otherwise (`defaultMs`, FORWARD_DEFAULT_TIMEOUT_MS unless the
 * front was started with another). Exported for the #146 test to check directly.
 */
export function forwardingTimeoutMs(request: unknown, defaultMs = FORWARD_DEFAULT_TIMEOUT_MS): number {
  const r = request as { method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } | null } | null;
  // Only a tools/call names a tool; any other method keeps the default.
  if (r?.method !== "tools/call") return defaultMs;
  const params = r.params;
  const name = typeof params?.name === "string" ? params.name : null;
  if (!name || !WAIT_TOOLS.has(name)) return defaultMs;
  const args = params?.arguments ?? {};
  const raw = (args as { timeoutSeconds?: unknown }).timeoutSeconds;
  const seconds = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(raw, CORE_MAX_WAIT_S) : CORE_DEFAULT_WAIT_S;
  return seconds * 1000 + FORWARD_TIMEOUT_MARGIN_MS;
}

/**
 * The result schema for verbatim forwarding: request() validates replies with
 * the SDK's safeParse, which runs a zod-v3 schema's own .safeParse and returns
 * the data untouched when the schema is a passthrough object (see the header
 * note). One shared instance; zod schemas are immutable.
 */
const anyResult = z.object({}).passthrough();

export interface StartFrontOpts {
  /** The release folder to start the core from, read fresh on every swap. */
  releaseDir: () => string;
  /** How long in-flight calls on a retired core may run (default 300,000 ms). */
  drainMs?: number;
  /** The forward timeout for calls that are not wait tools (default FORWARD_DEFAULT_TIMEOUT_MS). */
  forwardDefaultTimeoutMs?: number;
  /** The agent-side transport (defaults to StdioServerTransport; tests inject InMemoryTransport). */
  transport?: Transport;
  /** Extra argv for the core child process. */
  coreArgs?: string[];
  /** Extra env for the core child process. */
  env?: Record<string, string>;
  /** Called after a swap settles: "swapped" or "failed", with the reason. */
  onSwap?: (result: "swapped" | "failed", reason?: string) => void;
  /** Task 12: the workspace whose runtime the poll watches (enables the poll). */
  ws?: string;
  /** Task 12: the poll interval in ms (default 60,000). */
  pollMs?: number;
}

/** A running front end. */
export interface Front {
  /** The SDK Server facing the agent. */
  server: Server;
  /** Swap to the release currently returned by opts.releaseDir. */
  swapCore(): Promise<"swapped" | "failed">;
  /** The core currently receiving new requests. */
  current(): CoreHandle | null;
  /** Stop the front: the core(s) and (in production) the agent transport. */
  stop(): Promise<void>;
}

/**
 * Start the front end: connect the agent-side transport, spawn the first
 * core from opts.releaseDir(), and forward every method. The first
 * initialize is captured and replayed onto every later core.
 */
export async function startFront(opts: StartFrontOpts): Promise<Front> {
  const drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
  const forwardDefaultMs = opts.forwardDefaultTimeoutMs ?? FORWARD_DEFAULT_TIMEOUT_MS;
  // The front declares the tools capability with listChanged so the SDK's
  // assertNotificationCapability lets notifications/tools/list_changed through
  // (dist/esm/server/index.js:175-179: "if (!this._capabilities.tools) throw").
  // Without it, sendNotification() rejects and the catch swallows the notice.
  const server = new Server(
    { name: "agent-bridge-front", version: frontVersion() },
    { capabilities: { tools: { listChanged: true } } },
  );
  let current: CoreHandle | null = null;
  let retired: CoreHandle | null = null;
  let initParams: object | null = null;
  let stopping = false;

  // The agent's initialize is answered from the FIRST core (its serverInfo
  // and capabilities are the agent's view), and its params are kept verbatim
  // for replaying onto later cores.
  server.setRequestHandler(InitializeRequestSchema, async (request, extra) => {
    initParams = request.params as unknown as object;
    const core = await spawnCore(opts.releaseDir(), initParams, { coreArgs: opts.coreArgs, env: opts.env });
    current = core;
    // #146: pass the SDK's own RequestOptions here too — the initialize
    // forward is a request like any other and must not die at the 60,000 ms
    // default on a slow-starting core, and a client cancelling its
    // initialize must abort it (RequestHandlerExtra.signal,
    // dist/esm/shared/protocol.d.ts:173-176).
    const result = await core.client.request(
      { method: "initialize", params: request.params } as never,
      anyResult as never,
      { timeout: forwardDefaultMs, signal: extra.signal },
    );
    return result as never;
  });
  server.setNotificationHandler(InitializedNotificationSchema, async () => {
    // Forward the initialized notification to the live core.
    try { await current?.client.notification({ method: "notifications/initialized" } as never); } catch { /* core gone; a swap will handle it */ }
  });

  // Everything else forwards to the core that is current WHEN THE MESSAGE
  // ARRIVES (in-flight requests therefore finish on the core that received
  // them: a request already forwarded keeps its promise chain).
  server.fallbackRequestHandler = async (request, extra) => {
    const core = current;
    if (!core) throw new Error("front: no core started (initialize first)");
    // #146: extra.signal is the abort signal the SDK ties to this incoming
    // request (RequestHandlerExtra.signal, dist/esm/shared/protocol.d.ts:173-176):
    // passing it in RequestOptions.signal makes the core-side request abort
    // and the SDK send notifications/cancelled to the core
    // (dist/esm/shared/protocol.js:705-711, 737-738).
    return (await forward(core, request, extra.signal)) as never;
  };
  server.fallbackNotificationHandler = async (notification) => {
    try { await current?.client.notification(notification as never); } catch { /* best effort */ }
  };

  /**
   * Swap to the release currently named by opts.releaseDir(). New requests
   * go to the new core; requests already forwarded to the old one finish
   * there, unless they exceed drainMs, when their promise is rejected with
   * a retry error. The old core is stopped once drained. A core that fails
   * to start or initialize leaves the old core serving and returns "failed".
   */
  const swapCore = async (): Promise<"swapped" | "failed"> => {
    if (stopping) return "failed";
    const prev = current;
    // No core yet (initialize not seen): the next initialize spawns from the
    // new release, which is exactly the semantics wanted.
    let next: CoreHandle;
    try {
      next = await spawnCore(opts.releaseDir(), initParams ?? {}, { coreArgs: opts.coreArgs, env: opts.env });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      opts.onSwap?.("failed", reason);
      return "failed";
    }
    // Re-route NEW requests atomically, then retire the old core.
    current = next;
    if (prev) {
      retired = prev;
      // Mark the core as retired BEFORE anything can stop it, so a request
      // already forwarded to it can tell a drain-cap close (retry) from a
      // live failure (rethrow) whatever the timer ordering.
      (prev as CoreHandle & { dead?: boolean }).dead = true;
      // Drain cap: give the old core until the cap to finish what it holds
      // (the front never blocks a swap on it). When the cap fires, the old
      // core is stopped; the SDK client then rejects its still-pending
      // requests with ConnectionClosed, which the forward() wrapper turns
      // into an explicit retry error for the agent.
      const cap = setTimeout(() => { void prev.stop(); }, drainMs);
      if (typeof cap === "object" && cap && typeof cap.unref === "function") cap.unref();
      void (async () => {
        await new Promise((r) => setTimeout(r, drainMs));
        clearTimeout(cap);
        await prev.stop();
        if (retired === prev) retired = null;
      })();
    }
    // Tools changed between cores -> tell the agent (protocol.md:168). The
    // SDK's notification method is notification() (dist/esm/shared/
    // protocol.js:817); assertNotificationCapability passes because the
    // front declares tools.listChanged above.
    if (prev && JSON.stringify(prev.tools) !== JSON.stringify(next.tools)) {
      try { await server.notification({ method: "notifications/tools/list_changed" } as never); } catch { /* agent may not listen */ }
    }
    opts.onSwap?.("swapped");
    return "swapped";
  };

  /**
   * Forward a request to `core`, turning the ConnectionClosed the SDK's
   * client gives when a retired core is stopped at the drain cap into an
   * explicit retry error (the plan: "an error reply telling the agent to
   * retry"). A close while the core is still current is a real failure and
   * is rethrown unchanged.
   */
  const forward = async (core: CoreHandle, request: unknown, signal?: AbortSignal) => {
    try {
      // #146: explicit RequestOptions (the SDK's own timeout/abort machinery,
      // dist/esm/shared/protocol.d.ts:61-98) instead of the 60,000 ms default
      // (protocol.js:8,740): the timeout covers the tool's own limit, and the
      // abort signal makes a client cancel reach the core
      // (notifications/cancelled, protocol.js:705-711,737-738).
      return await core.client.request(request as never, anyResult as never, {
        timeout: forwardingTimeoutMs(request, forwardDefaultMs),
        signal,
      });
    } catch (e) {
      if ((core as CoreHandle & { dead?: boolean }).dead && isDrainCapError(e)) {
        throw new Error(`the bridge server was updated while this call was running; please retry (drain cap ${drainMs} ms reached)`);
      }
      throw e;
    }
  };
  const isDrainCapError = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    return /connection closed/i.test(msg);
  };

  // Task 12: record each swap outcome for doctor, and broadcast UPDATE FAILED
  // through the workspace mailbox (the updater broadcasts UPDATE APPLIED; the
  // front's own failures must reach the seats the same way — spec §6).
  const versionOf = (dir: string | null | undefined): string | undefined =>
    dir ? path.basename(dir) : undefined;
  const recordSwap = async (result: "swapped" | "failed", version: string | undefined, reason?: string): Promise<void> => {
    if (!opts.ws) return;
    if (result === "swapped") {
      writeFrontState(opts.ws, { at: new Date().toISOString(), result: "OK", version });
    } else {
      writeFrontState(opts.ws, { at: new Date().toISOString(), result: "WARN", version, reason });
      try {
        // Dynamic import: resolved through the same loader as this module
        // (tsx maps ./mailbox.js to the TS source in dev; the built file in
        // production), where a createRequire require() would not.
        const { sendMessage } = await import("./mailbox.js");
        sendMessage(opts.ws, "front", "*", `UPDATE FAILED ${version ?? "unknown"}: ${reason ?? "the new core failed to start"}; the previous core keeps serving`, { subject: "update" });
      } catch { /* mailbox may not exist yet */ }
    }
  };

  // Task 12: the poll. When opts.ws is set, watch the workspace runtime: a
  // release NEWER than the one serving triggers exactly one swap (the release
  // the current core runs is remembered, so a settled swap never re-fires).
  let pollTimer: NodeJS.Timeout | null = null;
  let swapping = false;
  const poll = async (): Promise<void> => {
    if (stopping || swapping) return;
    const newest = newestRuntimeRelease(opts.ws!);
    if (!newest) return;
    const serving = current?.releaseDir;
    if (!serving) return;
    if (path.resolve(newest) === path.resolve(serving)) return;
    if (cmpVersions(path.basename(newest), path.basename(serving)) <= 0) return;
    swapping = true;
    try {
      const r = await swapCore();
      await recordSwap(r, versionOf(opts.releaseDir()), r === "failed" ? "the new core failed to start" : undefined);
    } finally {
      swapping = false;
    }
  };
  if (opts.ws) {
    pollTimer = setInterval(() => { void poll(); }, opts.pollMs ?? 60_000);
    if (typeof pollTimer === "object" && pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
  }

  // In production, the agent-side transport is stdio and Node exits when it
  // closes. A core dying in service is NOT the front's death: report and
  // keep the agent connection; the next swap (Task 12's trigger) restores a
  // core. Here the front only closes when stop() is called.
  const transport = opts.transport ?? new StdioServerTransport();
  await server.connect(transport);

  return {
    server,
    swapCore,
    current: () => current,
    stop: async () => {
      stopping = true;
      if (pollTimer) clearInterval(pollTimer);
      const c = current;
      current = null;
      try { await c?.stop(); } catch { /* already gone */ }
      try { await server.close(); } catch { /* already closed */ }
    },
  };
}

// Entry point: `node front.js` runs the front over stdio, resolving the
// release folder from the workspace runtime the way the configs point at it.
// The config writers (cli/agent-bridge.mjs configFor) start the front as
// `node <release>/server/build/front.js --front-workspace <ws>`, so the poll
// is on from the first start; AGENT_BRIDGE_RELEASE_DIR names a release
// directly for a workspace with no runtime yet.
const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  // #103: --workspace names the same thing as --front-workspace (every host's
  // config now passes an explicit --workspace), so both are accepted here.
  const frontFlag = process.argv.indexOf("--front-workspace");
  const wsFlag = process.argv.indexOf("--workspace");
  const wsArg = frontFlag > -1 ? process.argv[frontFlag + 1] : wsFlag > -1 ? process.argv[wsFlag + 1] : undefined;
  const ws = wsArg ? path.resolve(wsArg) : process.env.AGENT_BRIDGE_WORKSPACE;
  const releaseDir = process.env.AGENT_BRIDGE_RELEASE_DIR ?? (ws ? newestRuntimeRelease(ws) ?? undefined : undefined);
  if (!releaseDir) {
    process.stderr.write("front: AGENT_BRIDGE_RELEASE_DIR (or --front-workspace) must name where to start the core from\n");
    process.exit(2);
  }
  await startFront({
    releaseDir: () => (ws ? newestRuntimeRelease(ws) ?? releaseDir! : releaseDir!),
    ...(ws ? { ws, coreArgs: ["--workspace", ws] } : {}),
  });
}
