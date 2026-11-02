// `npm test` (#142 item 9): the entry old updaters (0.7.2-0.7.6) run inside a
// staging folder — they stage the fixed release THEIR way, once:
// `npm run setup && npm test` (0.7.6: `npm test -- --log tmp/staged-smoke.log`
// with AB_TEST_FILES set) with cwd = the staging folder. The owner's ruling
// (2026-11-01, #142: "You shouldn't be running tests on other machines. These
// are live machines writing code and being used for business.") forbids
// running the suite there.
//
// #142 round 4 (review, HIGH): this script is the small integrity check
// EVERYWHERE — the expected build outputs exist and are non-empty, and the
// three package.json versions agree. It never delegates to the suite, ignores
// every argument (`-- --log x`) and env var (AB_TEST_FILES), writes NOTHING,
// and exits 0 when intact, non-zero when not. Round 3 told staging apart by a
// .agent-bridge/runtime/ path, but old updaters on the legacy shared-home
// layout stage into `${home}-staging` (e.g. ~/.agent-bridge-staging), which no
// path rule recognised, so the suite ran there. With no detection at all there
// is nothing to mis-detect. The dev workspace and the release gate run the
// full suite with `npm run test:full` (scripts/run-tests.mjs; README).
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
// #142 round 3: the suite imports this module for stagingIntegrityCheck
// (test/v142-staging-safe-test.test.ts), so the entry point runs ONLY when
// node was started with THIS file as the main module — never on import.
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const problem = stagingIntegrityCheck(packageRoot);
  if (problem) {
    console.error(`agent-bridge ${path.basename(packageRoot)}: ${problem}`);
    process.exit(1);
  }
  // v0.7.7: the line must not read as a gate pass — it says plainly that this
  // is an integrity check, that 0 tests ran, and where the release gate is.
  console.log(`agent-bridge integrity check passed (not a test run: 0 tests ran): build outputs present and versions match (${EXPECTED_OUTPUTS.join(", ")}); the release gate is \`npm run test:full\``);
  process.exit(0);
}
