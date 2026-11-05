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
// The second long call (an ask reply just past 60 s) is in
// v146-front-ask.test.ts: on Node 20 the runner's 120 s limit covers a whole
// file, so the two calls that must outlast 60 s cannot share one.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { anyResult, cancelLogPath, makeCore, sleep, startFront, SDK_DEFAULT_TIMEOUT_MS } from "./helpers/front-146.js";
// The fix's own margin (server/src/front.ts #146): imported from the source
// module so the test and the fix cannot drift apart.
import { FORWARD_TIMEOUT_MARGIN_MS } from "../server/src/front.js";

describe("#146: the front no longer imposes the SDK's 60 s default on long calls", () => {
  const MARGIN_MS = FORWARD_TIMEOUT_MARGIN_MS;

  it("a tool call slower than the SDK's 60 s default returns normally, not -32001", { timeout: 100_000 }, async () => {
    // The SDK does not export DEFAULT_REQUEST_TIMEOUT_MSEC and offers no
    // documented option to lower it for a whole client, so this test uses the
    // real wait: 65 s (just over the 60 s default) inside the core. Without
    // the fix this call dies at ~60 s with "MCP error -32001: Request timed out".
    const s = await startFront(makeCore("over-default", cancelLogPath()));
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
    // timeoutSeconds gets a front timeout of timeoutSeconds*1000 + MARGIN_MS.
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
    // A front started with a lower default uses it for non-wait calls only.
    assert.strictEqual(forwardingTimeoutMs(call("send", {}), 8_000), 8_000);
    assert.strictEqual(forwardingTimeoutMs(call("wait_for_messages", { timeoutSeconds: 12 }), 8_000), 12_000 + MARGIN_MS);
  });

  it("over the wire, a wait_for_messages longer than the front's default returns, while an ordinary call that long times out", { timeout: 40_000 }, async () => {
    // Review MEDIUM: only this proves the front's tool-name check end to end.
    // The front is started with an 8 s default for non-wait calls (the
    // shipped default is 120 s; lowered so the test stays short). The wait
    // asks for 12 s and replies at 10 s, past the 8 s default, so it must
    // return; the control, a plain slow call of 10 s, must time out at 8 s.
    const DEFAULT_MS = 8_000;
    const s = await startFront(makeCore("wait-over-default", cancelLogPath()), DEFAULT_MS);
    try {
      const r = await s.call("wait_for_messages", { timeoutSeconds: 12, replyAfterMs: 10_000 }, 30_000);
      assert.strictEqual((r as { content: Array<{ text: string }> }).content[0].text, "waited", "the wait returned after the front's default would have cut it");
      const control = await s.call("slow", { ms: 10_000 }, 30_000).then(
        () => "resolved",
        (e: unknown) => `rejected: ${String((e as Error)?.message ?? e)}`,
      );
      assert.match(control, /reject.*(timed out|-32001)/i, `an ordinary call longer than the front's default must time out, got: ${control}`);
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
