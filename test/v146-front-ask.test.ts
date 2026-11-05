// #146, the ask shape: a reply that lands just past the SDK's 60 s default
// (the moment MCP error -32001 fired before the fix) must still be returned
// through the front. Its own file because on Node 20 the runner's 120 s limit
// covers a whole file, and the 65 s call in v146-front-timeout.test.ts cannot
// share one with this 62 s call. Setup and grounding: helpers/front-146.ts and
// the header of v146-front-timeout.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert";
import { cancelLogPath, makeCore, startFront, SDK_DEFAULT_TIMEOUT_MS } from "./helpers/front-146.js";

describe("#146: an ask reply after the SDK's 60 s default", () => {
  it("an ask whose reply arrives after the SDK default returns the reply", { timeout: 100_000 }, async () => {
    // Real wait: the SDK default is not lowerable through a documented option.
    const s = await startFront(makeCore("ask-over-default", cancelLogPath()));
    try {
      const r = await s.call("slow", { ms: SDK_DEFAULT_TIMEOUT_MS + 2_000, tag: "late-reply" }, SDK_DEFAULT_TIMEOUT_MS + 12_000);
      assert.strictEqual((r as { content: Array<{ text: string }> }).content[0].text, "late-reply", "the reply arrived after the SDK default and was returned");
    } finally {
      await s.agent.close().catch(() => {});
      await s.front.stop();
    }
  });
});
