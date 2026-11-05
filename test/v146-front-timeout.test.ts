// #146: the front used to forward every tool call with no RequestOptions, so
// the SDK's DEFAULT_REQUEST_TIMEOUT_MSEC (60,000 ms — dist/esm/shared/
// protocol.js:8) killed wait_for_messages (up to 3,600 s) and long ask calls
// at 60 s with MCP error -32001, whatever timeout the host set. The fix
// (server/src/front.ts): the front derives the request timeout from the
// tool's own timeoutSeconds plus a margin, keeps a sane default for every
// other call, and passes the incoming request's abort signal through so a
// client cancel reaches the core.
//
// Grounding (vendored SDK sources at the installed 1.32.1, read in full for
// the surface used here):
// - RequestOptions.timeout / .signal / .resetTimeoutOnProgress /
//   .maxTotalTimeout — dist/esm/shared/protocol.d.ts:61-98 (and the
//   RequestHandlerExtra.signal the fallback handler receives at
//   protocol.d.ts:173-176).
// - "const timeout = options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC" —
//   dist/esm/shared/protocol.js:740; DEFAULT_REQUEST_TIMEOUT_MSEC = 60000
//   at protocol.js:8.
// - options.signal abort -> cancel() -> notifications/cancelled sent to the
//   core and the pending request rejected — dist/esm/shared/protocol.js:737-738.
//
// Every test uses the REAL front (server/src/front.ts) against a REAL core
// child process, started exactly the way test/front.test.ts starts them:
// InMemoryTransport towards the front's agent side, StdioClientTransport
// (inside core-manager) towards the core. Folders come from the tracked
// temp-dir helper (#113).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { z } from "../server/node_modules/zod/v3/index.js";
// The front's own anyResult (front.ts header note): a passthrough zod/v3
// object is the verbatim pass-through shape the SDK's safeParse accepts.
const anyResult = z.object({}).passthrough();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SDK = (p: string) => path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p);
const pathToFile = (p: string) => `file://${p.split(path.sep).join("/")}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The fix's own margin (server/src/front.ts #146): imported from the source
// module so the test and the fix cannot drift apart (front.js imports the
// SDK, as front.test.ts already does when it imports startFront).
import { FORWARD_TIMEOUT_MARGIN_MS } from "../server/src/front.js";

/**
 * The SDK's DEFAULT_REQUEST_TIMEOUT_MSEC (dist/esm/shared/protocol.js:8) is
 * 60,000 ms — not exported, so re-measured from the same constant the defect
 * is about. If the SDK ever changes the default, this line follows it.
 */
const SDK_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A fake core "release" for #146: `slow` waits `ms` then answers; `never`
 * never answers; `watch_cancel` records a notifications/cancelled arrival in
 * a file and never answers on its own. Written with the SDK's own McpServer +
 * StdioServerTransport, the same way front.test.ts builds its releases.
 */
function makeCore(name: string, cancelLog: string): string {
  const dir = mkdtemp(`ab-146-${name}-`);
  const script = path.join(dir, "server", "build", "index.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ name: "fake-core", version: "1.0.0", type: "module", main: "build/index.js" }) + "\n");
  fs.writeFileSync(
    script,
    [
      `import * as fs from "node:fs";`,
      `import { McpServer } from ${JSON.stringify(pathToFile(SDK("server/mcp.js")))}`,
      `import { StdioServerTransport } from ${JSON.stringify(pathToFile(SDK("server/stdio.js")))}`,
      `import { z } from ${JSON.stringify(pathToFile(path.join(root, "server", "node_modules", "zod", "index.js")))}`,
      `const CANCEL_LOG = ${JSON.stringify(cancelLog)};`,
      `const server = new McpServer({ name: ${JSON.stringify(name)}, version: "1.0.0" });`,
      `server.registerTool("slow", { description: "wait then answer", inputSchema: { ms: z.number(), tag: z.string().optional() } }, async ({ ms, tag }) => { await new Promise((r) => setTimeout(r, Number(ms))); return { content: [{ type: "text", text: tag ? String(tag) : "done" }] }; });`,
      // A cancelled client sends notifications/cancelled over the wire
      // (dist/esm/shared/protocol.js:705-711). The SDK's Protocol consumes it
      // with its own registered CancelledNotificationSchema handler
      // (protocol.js:27-29 -> _oncancel at protocol.js:173), so a
      // fallbackNotificationHandler never sees it; the observable effect on
      // the SERVER side is the abort signal the request's handler received
      // (protocol.js:338-343). The never tool polls that signal: if the front
      // forwarded the abort, this fires; if not, it never does.
      // #146 review: a wait-tool name over the wire. It answers after
      // replyAfterMs, so a reply later than the front's 120 s default proves
      // the front applied timeoutSeconds + margin for this tool name.
      `server.registerTool("wait_for_messages", { description: "fake wait", inputSchema: { timeoutSeconds: z.number().optional(), replyAfterMs: z.number() } }, async ({ replyAfterMs }) => { await new Promise((r) => setTimeout(r, Number(replyAfterMs))); return { content: [{ type: "text", text: "waited" }] }; });`,
      `server.registerTool("never", { description: "never answers", inputSchema: {} }, async (_args, extra) => {`,
      `  await new Promise((resolve) => {`,
      `    const timer = setInterval(() => { fs.appendFileSync(CANCEL_LOG + ".heartbeat", "."); }, 5000);`,
      `    extra.signal.addEventListener("abort", () => { clearInterval(timer); fs.appendFileSync(CANCEL_LOG, JSON.stringify({ requestId: String(extra.requestId ?? "?"), reason: String(extra.signal.reason) }) + "\\n"); resolve(undefined); });`,
      `  });`,
      `  return { content: [{ type: "text", text: "cancelled" }] };`,
      `});`,
      `await server.connect(new StdioServerTransport());`,
      ``,
    ].join("\n"),
  );
  return dir;
}

describe("#146: the front no longer imposes the SDK's 60 s default on long calls", () => {
  // The margin the fix adds on top of the tool's own timeout (front.ts):
  // imported, so a change to the source can't silently drift from the test.
  const MARGIN_MS = FORWARD_TIMEOUT_MARGIN_MS;

  /** Start the real front against the given release, with a real agent-side
   * Client over InMemoryTransport (front.test.ts's own pattern). */
  async function startFront(releaseDir: string) {
    const { startFront: start } = await import("../server/src/front.js");
    const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
    const front = await start({ releaseDir: () => releaseDir, drainMs: 8000, transport: frontSide, coreArgs: [] });
    const agent = new Client({ name: "test-agent", version: "1.0.0" });
    await agent.connect(agentSide);
    // The AGENT-side request also takes RequestOptions (client/index.d.ts:431):
    // without its own timeout the agent would die at the same 60 s default
    // the defect is about, and the test would prove nothing about the front.
    const call = (name: string, args: Record<string, unknown> = {}, timeoutMs?: number) =>
      agent.request({ method: "tools/call", params: { name, arguments: args } } as never, anyResult as never, timeoutMs ? { timeout: timeoutMs } : undefined);
    return { front, agent, call };
  }

  it("a tool call slower than the SDK's 60 s default returns normally, not -32001", { timeout: 120_000 }, async () => {
    // The SDK does not export DEFAULT_REQUEST_TIMEOUT_MSEC and offers no
    // documented option to lower it for a whole client, so this test uses the
    // real wait: 65 s (just over the 60 s default) inside the core, under the
    // 120 s test timeout. Without the fix this call dies at ~60 s with
    // "MCP error -32001: Request timed out" (the reviewer's 70 s reproduction).
    const s = await startFront(makeCore("over-default", path.join(mkdtemp("ab-146-logs-"), "cancel.log")));
    try {
      const ms = SDK_DEFAULT_TIMEOUT_MS + 5_000; // 65,000 ms
      const started = Date.now();
      const r = await s.call("slow", { ms, tag: "survived" }, ms + 10_000);
      const took = Date.now() - started;
      assert.strictEqual((r as { content: Array<{ text: string }> }).content[0].text, "survived", "the call completed after the SDK default would have fired");
      assert.ok(took >= ms, `the call really waited, took ${took} ms`);
    } finally {
      await s.agent.close().catch(() => {});
      await s.front.stop();
    }
  });

  it("wait_for_messages-shaped long calls are covered by the caller's timeout plus a margin", { timeout: 20_000 }, async () => {
    // Direct check of the fix's rule: a tools/call whose arguments carry
    // timeoutSeconds gets a front timeout of timeoutSeconds*1000 + MARGIN_MS
    // (server/src/front.ts). Modelled with the slow tool (the real
    // wait_for_messages path is exercised above through the same forwarding);
    // a call asking to wait 3 s must still be alive at 1 s past the SDK-shaped
    // mid-window and finish — and the margin must not be negative or tiny.
    const { forwardingTimeoutMs, FORWARD_DEFAULT_TIMEOUT_MS, CORE_MAX_WAIT_S } = await import("../server/src/front.js");
    const call = (name: string, args: Record<string, unknown>) => ({ method: "tools/call", params: { name, arguments: args } });
    // Exact values (review LOW): the wait tools get timeoutSeconds + margin.
    assert.strictEqual(forwardingTimeoutMs(call("wait_for_messages", { timeoutSeconds: 3 })), 3_000 + MARGIN_MS);
    assert.strictEqual(forwardingTimeoutMs(call("ask", { timeoutSeconds: 200 })), 200_000 + MARGIN_MS);
    // The core's own 300 s default when timeoutSeconds is absent.
    assert.strictEqual(forwardingTimeoutMs(call("wait_for_messages", {})), 300_000 + MARGIN_MS);
    // Capped at the core's MAX_WAIT_S, so a huge value never overflows Node's timer.
    assert.strictEqual(forwardingTimeoutMs(call("ask", { timeoutSeconds: 10_000_000 })), CORE_MAX_WAIT_S * 1000 + MARGIN_MS);
    // Every other tool, and any method that is not tools/call, keeps the default above 60 s.
    assert.strictEqual(forwardingTimeoutMs(call("send", {})), FORWARD_DEFAULT_TIMEOUT_MS);
    assert.ok(FORWARD_DEFAULT_TIMEOUT_MS > SDK_DEFAULT_TIMEOUT_MS);
    assert.strictEqual(forwardingTimeoutMs({ method: "resources/read", params: { name: "wait_for_messages", arguments: { timeoutSeconds: 900 } } }), FORWARD_DEFAULT_TIMEOUT_MS);
  });

  it("an ask whose reply arrives after the SDK default returns the reply", { timeout: 120_000 }, async () => {
    // The ask shape: the reply lands just past 60 s (the moment -32001 fired
    // before the fix). The front must still return it. Real wait, same reason
    // as the first test: the SDK default is not lowerable through a
    // documented option.
    const s = await startFront(makeCore("ask-over-default", path.join(mkdtemp("ab-146-logs-"), "cancel.log")));
    try {
      const r = await s.call("slow", { ms: SDK_DEFAULT_TIMEOUT_MS + 2_000, tag: "late-reply" }, SDK_DEFAULT_TIMEOUT_MS + 12_000);
      assert.strictEqual((r as { content: Array<{ text: string }> }).content[0].text, "late-reply", "the reply arrived after the SDK default and was returned");
    } finally {
      await s.agent.close().catch(() => {});
      await s.front.stop();
    }
  });

  it("a real wait_for_messages over the wire outlives the front's 120 s default when timeoutSeconds asks for longer", { timeout: 170_000 }, async () => {
    // Review MEDIUM: only this proves the front's tool-name check. The reply
    // lands at 124 s, past the 120 s every other call gets; with
    // timeoutSeconds 130 the front allows 135 s, so the call must return.
    const s = await startFront(makeCore("wait-over-default", path.join(mkdtemp("ab-146-logs-"), "cancel.log")));
    try {
      const r = await s.call("wait_for_messages", { timeoutSeconds: 130, replyAfterMs: 124_000 }, 150_000);
      assert.strictEqual((r as { content: Array<{ text: string }> }).content[0].text, "waited");
    } finally {
      await s.agent.close().catch(() => {});
      await s.front.stop();
    }
  });

  it("a client cancel reaches the core (the front forwards the abort signal)", { timeout: 30_000 }, async () => {
    const logs = mkdtemp("ab-146-cancel-");
    const cancelLog = path.join(logs, "cancel.log");
    const s = await startFront(makeCore("cancel-core", cancelLog));
    try {
      // Cancel the client-side call through the SDK's own abort path:
      // RequestOptions.signal aborts request() AND sends
      // notifications/cancelled to the server (dist/esm/shared/protocol.js:705-711,
      // 737-738). That aborts the front handler's extra.signal
      // (protocol.js:338-343); the fix forwards it into the core-side request,
      // whose abort sends notifications/cancelled to the core and aborts the
      // tool handler's own signal (protocol.js:27-29, 173). Before the fix
      // the front passed no signal, so the core's `never` tool hung forever
      // with nothing ever reaching it.
      const controller = new AbortController();
      const agentCall = s.agent.request({ method: "tools/call", params: { name: "never", arguments: {} } } as never, anyResult as never, { signal: controller.signal });
      const rejection = agentCall.then(
        () => "resolved",
        (e: unknown) => `rejected: ${String((e as Error)?.message ?? e)}`,
      );
      await sleep(1_500); // the call is in flight on the core
      controller.abort();
      const outcome = await rejection;
      assert.match(String(outcome), /reject/i, `the aborted client call rejects (SDK: AbortError), got: ${outcome}`);
      // Give the notifications/cancelled a moment to travel front -> core.
      await sleep(1_500);
      assert.ok(fs.existsSync(cancelLog), "the core received notifications/cancelled: the abort reached it through the front");
      const entries = fs.readFileSync(cancelLog, "utf8").trim().split("\n").filter(Boolean);
      assert.ok(entries.length >= 1, `at least one cancel reached the core, got ${JSON.stringify(entries)}`);
      const ids = entries.map((l) => JSON.parse(l) as { requestId?: unknown }).map((p) => p.requestId);
      assert.ok(ids.every((id) => id !== undefined && id !== "?"), `each cancelled request is identified by its real request id: ${JSON.stringify(entries)}`);
    } finally {
      await s.agent.close().catch(() => {});
      await s.front.stop();
    }
  });
});
