// Part 1 of the v0.7.0 brief (v070-runner-log-updater): the test runner writes
// its own log, so a gate command needs no `>` redirect (which the host stops
// for a click to approve). Contract:
//   - `--log <path>` (or AGENT_BRIDGE_TEST_LOG) writes the full child output
//     to that file and still prints the summary lines (tests/pass/fail/skipped)
//     to stdout;
//   - relative paths resolve against the package root (not the caller's cwd);
//   - the log folder is created when missing;
//   - the exit code is unchanged (a failing suite still exits non-zero);
//   - the summary names the node version (process.version) so a Node 20.12.2
//     gate run can prove which node ran it.
// Seen failing first: resolveLogPath/logSummary/parseTestSummary did not exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp, shortDir } from "./helpers/temp-dir.js";
import { fileURLToPath } from "node:url";
import { parseTestSummary, resolveLogPath, runTestFiles, summaryLines } from "../scripts/run-tests.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("resolveLogPath: relative paths resolve against the package root, folders are made", () => {
  const tmp = mkdtemp("ab-log-");
  const rel = path.relative(root, path.join(tmp, "nested", "gate.txt"));
  const abs = resolveLogPath(rel, { root });
  assert.equal(abs, path.resolve(root, rel));
  assert.ok(fs.existsSync(path.dirname(abs)), "the log folder is created when missing");
});

test("resolveLogPath: no log requested returns null", () => {
  assert.equal(resolveLogPath(undefined, { root, env: {} }), null);
});

test("resolveLogPath: AGENT_BRIDGE_TEST_LOG is honoured when --log is absent", () => {
  const p = resolveLogPath(undefined, { root, env: { AGENT_BRIDGE_TEST_LOG: "tmp/env-gate.txt" } });
  assert.equal(p, path.resolve(root, "tmp/env-gate.txt"));
});

test("parseTestSummary: pulls the counts from node:test summary lines (TAP and spec forms)", () => {
  const tap = "# tests 12\n# suites 2\n# pass 11\n# fail 1\n# skipped 0\n";
  assert.deepEqual(parseTestSummary(tap), { tests: 12, pass: 11, fail: 1, skipped: 0 });
  const spec = "ℹ tests 12\nℹ suites 2\nℹ pass 11\nℹ fail 1\nℹ skipped 0\n";
  assert.deepEqual(parseTestSummary(spec), { tests: 12, pass: 11, fail: 1, skipped: 0 });
});

test("parseTestSummary: missing lines give null counts, never a throw", () => {
  assert.deepEqual(parseTestSummary("nothing here"), { tests: null, pass: null, fail: null, skipped: null });
});

// Part 0 of brief v070-update-notices-windows-kill: with --log, the runner must
// print only ITS OWN summary — the last complete block — never a nested fixture
// suite's summary (a test that runs a deliberately failing fixture through the
// real runner puts that fixture's "tests 1 / fail 1" into the same output, and
// the lead's gate printed a false fail block above the real totals).
test("summaryLines: a nested fixture's summary followed by the real one prints only the real one", () => {
  const log = [
    "not ok 1 fixture test",
    "# tests 1",
    "# pass 0",
    "# fail 1",
    "# skipped 0",
    "ok 1 real test",
    "# tests 447",
    "# pass 446",
    "# fail 0",
    "# skipped 1",
  ].join("\n");
  const lines = summaryLines(log);
  assert.deepEqual(
    lines,
    ["# tests 447", "# pass 446", "# fail 0", "# skipped 1", `node ${process.version}`],
    "only the outer run's own summary block (the last complete one) is printed",
  );
});

test("summaryLines: output with no summary lines still names the node version", () => {
  assert.deepEqual(summaryLines("nothing here"), [`node ${process.version}`]);
});

test("the runner writes its own log and still prints the summary (real entry point)", () => {
  const tmp = mkdtemp("ab-log-");
  const log = path.join(tmp, "gate.txt");
  // A deliberately failing one-file suite through the runner's own function:
  // the exit code stays non-zero AND the log still gets written with the failure.
  const fixture = path.join(tmp, "failing.test.ts");
  fs.writeFileSync(fixture, 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("fails", () => { assert.fail("planned failure"); });\n');
  const failingLog = path.join(tmp, "failing.txt");
  const r = runTestFiles([fixture], { timeoutMs: 30000, stdio: "pipe", log: failingLog });
  assert.notEqual(r.status, 0, "the failing fixture exits non-zero");
  assert.match(fs.readFileSync(failingLog, "utf8"), /planned failure/, "the log holds the failure output");
  // Now the runner's own contract: run a passing one-file suite through the
  // real CLI entry point with --log, from a DIFFERENT cwd (relative path must
  // still resolve against the package root).
  const pass = path.join(tmp, "passing.test.ts");
  fs.writeFileSync(pass, 'import { test } from "node:test";\ntest("passes", () => {});\n');
  const logArg = path.relative(root, path.join(tmp, "nested", "gate.txt"));
  // npm is a .cmd script on Windows, which needs a shell there (as scripts/setup.mjs does);
  // under the shell this call's own paths are quoted (the runner's inner npx call is not; #100 note).
  const win = process.platform === "win32";
  const q = (s: string) => (win ? `"${s}"` : s);
  // #113 round 2: the CLI child must be a genuine TOP-LEVEL run. Under the
  // #113 outer runner this process carries AGENT_BRIDGE_NESTED_RUNNER=1 and
  // a TMPDIR pointing at the OUTER run's per-run folder; a child that kept
  // either would judge the outer run's in-flight folders. Strip both and
  // give the run its own isolated base. #142 round 3: AGENT_BRIDGE_TEST_RUN
  // (the runner's own child marker) is stripped too — with it inherited, the
  // child's runner would refuse to start.
  const { AGENT_BRIDGE_NESTED_RUNNER, AGENT_BRIDGE_TEST_RUN, TMPDIR, TMP, TEMP, ...topEnv } = process.env;
  // #142 round 4: `npm test` is the integrity check only; the runner's real
  // entry point is `npm run test:full`.
  // v0.7.7: the child's base is a SHORT tracked folder (shortDir) — a base
  // under this test's TMPDIR (the outer per-run folder) is too long for tsx's
  // pipe, and the runner now refuses instead of falling back.
  const rr = spawnSync(win ? "npm.cmd" : "npm", ["--prefix", q(root), "run", "test:full", "--", "--log", q(logArg)], {
    cwd: tmp,
    encoding: "utf8",
    env: { ...topEnv, AB_TEST_FILES: pass, AGENT_BRIDGE_TEST_TMP: shortDir("lg") },
    shell: win,
  });
  assert.equal(rr.status, 0, `runner exit 0, stdout: ${rr.stdout?.slice(-500)} stderr: ${rr.stderr?.slice(-500)}`);
  const written = fs.readFileSync(path.resolve(root, logArg), "utf8");
  assert.match(written, /tests \d+/, "the log holds the child's full output");
  assert.match(rr.stdout, /tests \d+/, "the summary lines are still printed to stdout");
  assert.match(rr.stdout, new RegExp(`node ${process.version}`), "the summary names the node version");
});
