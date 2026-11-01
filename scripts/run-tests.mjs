// Runs every test/*.test.ts with tsx's test runner. Finds the files itself so it
// works the same under Windows' cmd (which does not expand wildcards) and macOS shells.
// Every test gets a per-test time limit (--test-timeout) so a hung test FAILS with its
// name instead of hanging the whole run (the 2h40m hang of 2026-10-26). The default is
// 120000 ms; AGENT_BRIDGE_TEST_TIMEOUT_MS overrides it (documented in README).
//
// runTestFiles() is exported so the suite can prove the limit itself: a test under
// test/fixtures/ runs a deliberately never-resolving file through this exact function.
//
// v0.7.0 Part 1 (brief v070-runner-log-updater): the runner writes its own log.
// `--log <path>` (or AGENT_BRIDGE_TEST_LOG) makes it capture the child's full output
// into that file and still print the summary lines (tests/pass/fail/skipped) plus the
// running node's process.version to stdout — so a gate command needs no `>` redirect,
// which the host stops for a click to approve. Relative paths resolve against the
// package root (the runner's own root, not the caller's cwd). The exit code is
// unchanged. AB_TEST_FILES (absolute paths, separator ":") restricts the run to
// specific files — used by the suite to exercise the CLI entry point cheaply.
import { readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function testTimeoutMs(env = process.env) {
  const v = Number.parseInt(env.AGENT_BRIDGE_TEST_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 120000;
}

/**
 * v0.7.0 Part 1: the log path a run should write, or null when none was asked for.
 * `cliLog` (from --log) wins over the AGENT_BRIDGE_TEST_LOG env var. A relative
 * path resolves against the package root. The log's folder is created when missing.
 * Pure apart from the folder creation, which the brief requires ("the folder is
 * created if missing").
 */
export function resolveLogPath(cliLog, { root = packageRoot, env = process.env } = {}) {
  const asked = cliLog ?? env.AGENT_BRIDGE_TEST_LOG;
  if (!asked) return null;
  const abs = path.resolve(root, asked);
  mkdirSync(path.dirname(abs), { recursive: true });
  return abs;
}

/**
 * v0.7.0 Part 1: the counts from node:test's own summary lines ("# tests 12",
 * "# pass 11", ...), or null per missing line. Hand-rolled parsing, justified
 * per the owner rules §3: what was checked — node:test's structured reporters
 * (`--test-reporter=tap`) still emit TAP the caller must re-parse. Why it falls
 * short: no reporter gives the summary counts as values from raw output; these
 * stable "# <kind> <n>" lines are the runner's own output format, the same
 * surface test/run-tests-timeout.test.ts pins.
 */
export function parseTestSummary(text) {
  const pick = (kind) => {
    // The spec reporter prints "ℹ tests 12"; TAP prints "# tests 12". Accept both.
    const m = new RegExp(`^(?:[#ℹ] )${kind} (\\d+)$`, "m").exec(String(text));
    return m ? Number(m[1]) : null;
  };
  return { tests: pick("tests"), pass: pick("pass"), fail: pick("fail"), skipped: pick("skipped") };
}

/**
 * The lines re-printed to stdout when the run is logged: the OUTER run's own
 * summary lines plus the node that ran them, so a Node 20.12.2 gate run can
 * prove which node executed it.
 *
 * v0.7.0 Part 0 (brief v070-update-notices-windows-kill): the child's output
 * can contain OTHER summary blocks — a test runs a deliberately failing
 * fixture suite through this same runner, and that fixture's own summary
 * ("tests 1 / fail 1") lands in the captured output, so the lead's gate
 * printed a false fail block above the real totals. Fix: print only the last
 * complete block — the outer run's own summary, which node:test always prints
 * last. A block is a run of consecutive summary-kind lines; "complete" means
 * it carries a "tests" count. The exit code stays the authority for pass/fail.
 */
export function summaryLines(output) {
  const kind = /^(?:# |ℹ )(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d+(?:\.\d+)?$/;
  const all = String(output).split(/\r?\n/);
  const blocks = [];
  let current = null;
  for (const line of all) {
    if (kind.test(line)) {
      if (!current) { current = []; blocks.push(current); }
      current.push(line);
    } else {
      current = null;
    }
  }
  const own = blocks.filter((b) => b.some((l) => /^(?:# |ℹ )tests \d+$/.test(l))).at(-1) ?? [];
  return [...own, `node ${process.version}`];
}

// Runs the given test files through tsx's test runner with a per-test timeout.
// Resolves { status, timeoutMs } once the child exits; a hung test makes the child
// itself fail that test (never resolving ones time out), so this always returns.
// With `log` (an absolute path), the child's full output is written to that file and
// the summary lines are printed to stdout; without it, output is inherited as before.
export function runTestFiles(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), stdio = "inherit", log = null } = {}) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  // Drop NODE_TEST_CONTEXT: a parent node:test run sets it for ITS children, and a
  // child that inherits it logs "node:test run() is being called recursively within
  // a test file. skipping running files" and exits 0 without running anything.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const opts = { cwd, shell: process.platform === "win32", env: { ...env, AGENT_BRIDGE_TEST_TIMEOUT_MS: String(timeoutMs) } };
  let r;
  if (log) {
    r = spawnSync(npx, ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files], { ...opts, stdio: ["inherit", "pipe", "pipe"], encoding: "buffer" });
    const full = `${r.stdout?.toString() ?? ""}${r.stderr?.toString() ?? ""}`;
    try { writeFileSync(log, full); } catch { /* the log is best-effort; the run's exit code is the gate */ }
    for (const line of summaryLines(full)) process.stdout.write(`${line}\n`);
  } else {
    r = spawnSync(npx, ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files], { ...opts, stdio });
  }
  return { status: r.status ?? 1, timeoutMs };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  // v0.7.0 Part 1: --log <path> (npm passes it through after --). Everything
  // after a bare "--" (npm's own separator) is dropped; the first --log wins.
  const argv = process.argv.slice(2).filter((a, i, all) => !(a === "--" && i === all.indexOf("--")));
  const i = argv.indexOf("--log");
  const log = resolveLogPath(i !== -1 ? argv[i + 1] : undefined);
  // AB_TEST_FILES: absolute file paths, ":"-separated (the suite's own CLI test).
  // Positional args ending in .test.ts (relative or absolute) restrict the run
  // to those files, so a gate can target one suite without the env var.
  const picked = (process.env.AB_TEST_FILES ?? "").split(path.delimiter).filter((f) => f && f.endsWith(".test.ts"));
  const positional = argv.filter((a) => a.endsWith(".test.ts"));
  const files = picked.length > 0 ? picked : positional.length > 0 ? positional : readdirSync("test").filter((n) => n.endsWith(".test.ts")).sort().map((n) => `test/${n}`);
  process.exit(runTestFiles(files, { log }).status);
}
