// Step 0 of the v0.6.5 brief: the test runner itself enforces a per-test time limit.
// A deliberately never-resolving test file under test/fixtures/ (not test/, so the
// suite never picks it up) must FAIL through the runner's own function within the
// limit, instead of hanging the run. Seen failing first against scripts/run-tests.mjs
// before it passed --test-timeout (the 2h40m hang of 2026-10-26).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTestFiles, testTimeoutMs } from "../scripts/run-tests.mjs";

test("runner times out a never-resolving test instead of hanging", async () => {
  // Small limit so this test itself stays fast; same code path as the suite default.
  const { status, timeoutMs } = await runTestFiles(["test/fixtures/never-resolving.test.ts"], {
    timeoutMs: 2000,
    stdio: "pipe",
  });
  assert.equal(status, 1, "the hung fixture must FAIL the child run, not exit 0");
  assert.ok(timeoutMs > 0, "the runner must pass a positive per-test timeout");
});

test("testTimeoutMs default and env override", () => {
  assert.equal(testTimeoutMs({}), 120000, "default per-test timeout is 120000 ms");
  assert.equal(testTimeoutMs({ AGENT_BRIDGE_TEST_TIMEOUT_MS: "5000" }), 5000);
  assert.equal(testTimeoutMs({ AGENT_BRIDGE_TEST_TIMEOUT_MS: "not-a-number" }), 120000);
  assert.equal(testTimeoutMs({ AGENT_BRIDGE_TEST_TIMEOUT_MS: "-1" }), 120000);
});
