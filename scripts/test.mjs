// `npm test` (#142 item 9): the entry old updaters (0.7.2-0.7.6) run inside a
// runtime staging folder — they stage the fixed release THEIR way, once:
// `npm run setup && npm test` with cwd under .agent-bridge/runtime/. The owner's
// ruling (2026-11-01, #142: "You shouldn't be running tests on other machines.
// These are live machines writing code and being used for business.") forbids
// running the full suite there, so this script is staging-safe by construction:
//
//   - inside a .agent-bridge/runtime/ tree (detected from the PATH — the cwd
//     contains an `.agent-bridge` folder with a `runtime` folder inside it,
//     never a hard-coded machine path): it runs only the small integrity check
//     — the expected build outputs exist and are non-empty, and the three
//     package.json versions agree. It writes NOTHING (no scratch, no logs) and
//     exits 0 when the staged release is intact, non-zero when it is not.
//   - anywhere else (the dev workspace), it delegates to the full suite,
//     scripts/run-tests.mjs — the same run `npm run test:full` gives, so a dev
//     habit of `npm test` keeps working. The release gate and the dev workspace
//     use `npm run test:full` directly (README, #142 item 9).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * True when `dir` sits inside a workspace's runtime tree: some ancestor folder
 * is `.agent-bridge` whose immediate child named `runtime` is also on the path
 * (i.e. the path contains the segments .../.agent-bridge/runtime/...). Pure
 * path-segment matching on the resolved directory — no machine path, no env
 * var, no cwd of any particular host.
 */
export function insideRuntimeTree(dir) {
  const parts = path.resolve(dir).split(path.sep);
  for (let i = 0; i + 1 < parts.length; i++) {
    if (parts[i] === ".agent-bridge" && parts[i + 1] === "runtime") return true;
  }
  return false;
}

/**
 * The staged integrity check, shared with the updater's own
 * EXPECTED_BUILD_OUTPUTS list (extension/updater.js) — the same outputs
 * `npm run setup` must produce: the packaged extension and the built server.
 * A staged release missing all of them is refused there; missing all of them
 * here fails the check the same way, so old updaters and new code agree on
 * what "intact" means.
 */
const EXPECTED_OUTPUTS = ["extension/agent-bridge.vsix", "server/build/index.js"];

/**
 * The small integrity check (item 9): every expected build output exists and is
 * non-empty, and the root/server/extension package.json versions all match.
 * Read-only: it opens files and closes them, writes nothing anywhere. Returns
 * null when intact, or a string naming the first problem found.
 */
export function stagingIntegrityCheck(root = packageRoot) {
  const missing = EXPECTED_OUTPUTS.filter((rel) => {
    try { return statSync(path.join(root, rel)).size <= 0; } catch { return true; }
  });
  if (missing.length === EXPECTED_OUTPUTS.length && missing.length > 0) {
    return `integrity check failed: none of the expected build outputs exist (${EXPECTED_OUTPUTS.join(", ")}); run npm run setup first`;
  }
  if (missing.length > 0) {
    return `integrity check failed: missing build output(s): ${missing.join(", ")}`;
  }
  const readVersion = (rel) => {
    try { return JSON.parse(readFileSync(path.join(root, rel), "utf8")).version; } catch { return undefined; }
  };
  const rootVersion = readVersion("package.json");
  if (!rootVersion) return "integrity check failed: no readable package.json version at the root";
  for (const rel of ["server/package.json", "extension/package.json"]) {
    const v = readVersion(rel);
    if (v !== rootVersion) {
      return `integrity check failed: ${rel} version ${v ?? "(none)"} does not match the root's ${rootVersion}`;
    }
  }
  return null;
}

// --- entry point -------------------------------------------------------------
// #142 round 3 (the runaway of 2026-11-02): the suite imports this module for
// insideRuntimeTree/stagingIntegrityCheck (test/v142-staging-safe-test.test.ts),
// so the entry point runs ONLY when node was started with THIS file as the
// main module — never on import. Before the guard, the import itself executed
// the delegation below inside a test process and started the full suite again
// (~70 concurrent suites on the owner's machine).
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  if (insideRuntimeTree(process.cwd())) {
    // Old-updater territory: cwd is a folder under .agent-bridge/runtime/. Run
    // ONLY the integrity check — never the suite — write nothing, exit 0 intact.
    const problem = stagingIntegrityCheck(packageRoot);
    if (problem) {
      console.error(`agent-bridge ${path.basename(packageRoot)}: ${problem}`);
      process.exit(1);
    }
    console.log(`agent-bridge integrity check passed: build outputs present and versions match (${EXPECTED_OUTPUTS.join(", ")}; full suite not run here by design, #142)`);
    process.exit(0);
  }

  // #142 round 3: never delegate to the full suite from inside a test-runner
  // tree. AGENT_BRIDGE_TEST_RUN=1 marks every runner child (scripts/
  // run-tests.mjs sets it); a test that reaches this entry point there gets a
  // one-line refusal, not a second suite.
  if (process.env.AGENT_BRIDGE_TEST_RUN === "1") {
    console.error("agent-bridge test: refusing to delegate to the full suite: AGENT_BRIDGE_TEST_RUN is set (this process is a test runner's child, #142)");
    process.exit(1);
  }

  // Dev workspace: the full suite, exactly as `npm run test:full` runs it.
  const r = spawnSync(process.execPath, [path.join(packageRoot, "scripts", "run-tests.mjs"), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}
