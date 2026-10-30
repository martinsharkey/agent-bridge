// Runs every test/*.test.ts with tsx's test runner. Finds the files itself so it
// works the same under Windows' cmd (which does not expand wildcards) and macOS shells.
// Every test gets a per-test time limit (--test-timeout) so a hung test FAILS with its
// name instead of hanging the whole run (the 2h40m hang of 2026-10-26). The default is
// 120000 ms; AGENT_BRIDGE_TEST_TIMEOUT_MS overrides it (documented in README).
//
// runTestFiles() is exported so the suite can prove the limit itself: a test under
// test/fixtures/ runs a deliberately never-resolving file through this exact function.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function testTimeoutMs(env = process.env) {
  const v = Number.parseInt(env.AGENT_BRIDGE_TEST_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 120000;
}

// Runs the given test files through tsx's test runner with a per-test timeout.
// Resolves { status, timeoutMs } once the child exits; a hung test makes the child
// itself fail that test (never resolving ones time out), so this always returns.
export function runTestFiles(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), stdio = "inherit" } = {}) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  // Drop NODE_TEST_CONTEXT: a parent node:test run sets it for ITS children, and a
  // child that inherits it logs "node:test run() is being called recursively within
  // a test file. skipping running files" and exits 0 without running anything.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const r = spawnSync(
    npx,
    ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files],
    { stdio, cwd, shell: process.platform === "win32", env: { ...env, AGENT_BRIDGE_TEST_TIMEOUT_MS: String(timeoutMs) } },
  );
  return { status: r.status ?? 1, timeoutMs };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const files = readdirSync("test").filter((n) => n.endsWith(".test.ts")).sort().map((n) => `test/${n}`);
  process.exit(runTestFiles(files).status);
}
