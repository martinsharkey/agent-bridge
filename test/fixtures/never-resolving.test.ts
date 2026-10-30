// Fixture: a deliberately never-resolving test, used by test/run-tests-timeout.test.ts
// to prove the runner's --test-timeout fails a hung test instead of hanging the run.
// It lives under test/fixtures/ (not test/) so run-tests.mjs never picks it up.
import { test } from "node:test";

test("never resolves on purpose", () => {
  return new Promise(() => {});
});
