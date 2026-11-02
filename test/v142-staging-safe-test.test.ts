// #142 items 9 and 10.
//
// Item 9: old updaters (0.7.2-0.7.6), already installed on user machines, stage
// the fixed release THEIR way once: `npm run setup && npm test` in a folder
// under .agent-bridge/runtime/. So the release's package.json `test` script
// must be safe and pass there: inside a runtime staging folder (detected by
// path, never a hard-coded machine path) it runs ONLY a small integrity check
// (build outputs exist, version matches), writes nothing outside the staging
// folder and exits 0 if intact. The full suite moved to `npm run test:full`
// (scripts/run-tests.mjs).
//
// Item 10: every staging step's log keeps the command's real output (stdout
// and stderr, tail-capped, e.g. 200 lines), never just "Command failed".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// #113 round 2/3: the env for a child that must behave as a TOP-LEVEL runner.
// Under the #142 outer runner this test process inherits
// AGENT_BRIDGE_NESTED_RUNNER=1 and a TMPDIR pointing at the outer run's
// per-run folder; both are stripped so the child is judged as its own run.
function topLevelEnv(extra = {}) {
  const { AGENT_BRIDGE_NESTED_RUNNER, TMPDIR, TMP, TEMP, ...rest } = process.env;
  return { ...rest, ...extra };
}
const updater = require(path.join(root, "extension", "updater.js"));

const testMjs = await import(pathToFileURL(path.join(root, "scripts", "test.mjs")).href);
const { insideRuntimeTree, stagingIntegrityCheck } = testMjs as {
  insideRuntimeTree: (dir: string) => boolean;
  stagingIntegrityCheck: (root?: string) => string | null;
};

// #113 round 3: a SHORT base — this suite can run under the runner from a
// deep worktree (dev/ab-wt-113), and a mkdtemp base under the repo's parent
// overflows the 100-byte tsx IPC socket budget, silently changing which code
// path every CLI child below takes. <repo parent>/.abt-142-<pid>- is always
// short enough, and is removed by this file's after() cleanup below.
const wsTmp = fs.mkdtempSync(path.join(path.dirname(root), `.abt-142-${process.pid}-`));
after(() => { try { fs.rmSync(wsTmp, { recursive: true, force: true }); } catch { /* best effort */ } });

test("#142 (9): insideRuntimeTree detects the .agent-bridge/runtime path shape by segments, not machine paths", () => {
  assert.equal(insideRuntimeTree(path.join("/any", "ws", ".agent-bridge", "runtime", "0.7.7")), true, "under runtime/<version>");
  assert.equal(insideRuntimeTree(path.join("/any", "ws", ".agent-bridge", "runtime", "staging")), true, "the staging folder itself");
  assert.equal(insideRuntimeTree(path.join("/any", "ws", ".agent-bridge", "runtime")), true, "the runtime root");
  assert.equal(insideRuntimeTree(path.join("/any", "ws", ".agent-bridge", "session-memory")), false, ".agent-bridge but not runtime");
  assert.equal(insideRuntimeTree(path.join("/any", "ws", "runtime", "0.7.7")), false, "runtime without .agent-bridge");
  assert.equal(insideRuntimeTree(path.join("/any", "my.agent-bridge", "runtime", "x")), false, "lookalike folder name is one segment, not two");
  assert.equal(insideRuntimeTree(root), false, "this dev tree is not a runtime staging folder");
});

test("#142 (9): the integrity check passes on this built tree and fails on a stripped one", () => {
  // This dev workspace is built (extension/agent-bridge.vsix + server/build/index.js
  // + matching versions); the check passes.
  assert.equal(stagingIntegrityCheck(root), null, `intact tree passes: ${stagingIntegrityCheck(root)}`);
  // A folder with no build outputs fails, naming the outputs.
  const empty = fs.mkdtempSync(path.join(wsTmp, "empty-"));
  assert.match(stagingIntegrityCheck(empty) ?? "", /expected build outputs/);
  // A version mismatch fails, naming the mismatching file.
  const mismatch = fs.mkdtempSync(path.join(wsTmp, "mismatch-"));
  for (const rel of ["extension/agent-bridge.vsix", "server/build/index.js"]) {
    fs.mkdirSync(path.join(mismatch, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(mismatch, rel), "x");
  }
  fs.writeFileSync(path.join(mismatch, "package.json"), JSON.stringify({ name: "agent-bridge", version: "9.9.9" }));
  fs.mkdirSync(path.join(mismatch, "server"), { recursive: true });
  fs.writeFileSync(path.join(mismatch, "server", "package.json"), JSON.stringify({ name: "agent-bridge-server", version: "0.0.1" }));
  fs.mkdirSync(path.join(mismatch, "extension"), { recursive: true });
  fs.writeFileSync(path.join(mismatch, "extension", "package.json"), JSON.stringify({ name: "agent-bridge", version: "9.9.9" }));
  assert.match(stagingIntegrityCheck(mismatch) ?? "", /server\/package\.json/);
});

test("#142 (9): `npm test` from a staging-shaped path runs only the integrity check, exits 0 and leaves nothing behind", { timeout: 120000 }, () => {
  // #142 round 3: a REAL staging-shaped tree — <scratch>/ws/.agent-bridge/
  // runtime/staging-x/ — holding a COPY of scripts/test.mjs (and
  // scripts/run-tests.mjs, so the delegated dev-workspace branch could in
  // principle resolve its spawn target: the point is the cwd/package-root
  // detection must keep us on the integrity-check branch, never reach the
  // delegation), minimal package.json files and placeholder build outputs.
  // cwd AND package root both sit inside the runtime tree; the old shape
  // (a staging folder outside any .agent-bridge/runtime path) never exercised
  // the real detection from npm's own process tree.
  const staging = path.join(wsTmp, "ws", ".agent-bridge", "runtime", "staging-x");
  fs.mkdirSync(path.join(staging, "scripts"), { recursive: true });
  fs.cpSync(path.join(root, "scripts", "test.mjs"), path.join(staging, "scripts", "test.mjs"));
  fs.cpSync(path.join(root, "scripts", "run-tests.mjs"), path.join(staging, "scripts", "run-tests.mjs"));
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  for (const pkg of [".", "server", "extension"]) {
    fs.mkdirSync(path.join(staging, pkg), { recursive: true });
    fs.writeFileSync(path.join(staging, pkg, "package.json"), JSON.stringify({ name: "agent-bridge", version, scripts: { test: "node scripts/test.mjs" } }));
  }
  for (const rel of ["extension/agent-bridge.vsix", "server/build/index.js"]) {
    fs.mkdirSync(path.dirname(path.join(staging, rel)), { recursive: true });
    fs.writeFileSync(path.join(staging, rel), "content");
  }
  // Snapshot the staging tree's contents; the run must leave nothing behind
  // (the integrity check writes nothing — no scratch, no logs, no node_modules).
  // #142 round 3: the env is a TOP-LEVEL one — under the outer runner this
  // process carries AGENT_BRIDGE_TEST_RUN=1, and the staging copy's test.mjs
  // must not see it (a real old-updater machine runs npm test outside any
  // runner tree; with the marker inherited, the round-3 refusal would fire
  // and fail this test for the wrong reason).
  const before = new Set(fs.readdirSync(staging, { recursive: true }));
  const r = spawnSync("npm", ["test"], { cwd: staging, encoding: "utf8", timeout: 120000, env: topLevelEnv() });
  assert.equal(r.status, 0, `npm test in staging must exit 0; out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /integrity check passed/, "the run names the integrity check");
  assert.ok(!/tsx --test|run-tests/.test(r.stdout), "the full suite did NOT run in staging");
  const after2 = new Set(fs.readdirSync(staging, { recursive: true }));
  for (const p of after2) assert.ok(before.has(p), `nothing new written in staging: ${p}`);
});

// #142 round 3 (the runaway of 2026-11-02): a runner started with
// AGENT_BRIDGE_TEST_RUN already in its env — exactly what the suite's own
// tests, and any process spawned as a runner child, carry — must REFUSE to
// start (non-zero exit, one clear line, nothing spawned), unless it explicitly
// opts into a nested run AND names files. A hard timeout proves it did not
// spawn the full suite: spawning ~70 suites would blow straight through it.
test("#142 round 3: run-tests with AGENT_BRIDGE_TEST_RUN set and no file list refuses, non-zero, spawning nothing", { timeout: 10000 }, () => {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "run-tests.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 8000,
    env: topLevelEnv({ AGENT_BRIDGE_TEST_RUN: "1" }),
  });
  assert.equal(r.status, 1, `must exit 1 (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /refusing to start/, "one clear refusal line on stderr");
  assert.ok(!r.stdout.includes("tests "), "no test run happened (no summary lines)");
  // And scripts/test.mjs never delegates to the full suite from inside a
  // runner tree either: same marker, same one-line refusal.
  const t = spawnSync(process.execPath, [path.join(root, "scripts", "test.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 8000,
    env: topLevelEnv({ AGENT_BRIDGE_TEST_RUN: "1" }),
  });
  assert.equal(t.status, 1, `test.mjs must exit 1 (got ${t.status}); out:\n${t.stdout}\n${t.stderr}`);
  assert.match(t.stderr, /refusing to delegate/, "test.mjs prints its one refusal line");
  assert.ok(!t.stdout.includes("tests "), "no test run happened through test.mjs either");
});

test("#142 (9): the full suite moved to test:full and package.json points test at the staging-safe script", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts.test, "node scripts/test.mjs", "npm test is the staging-safe entry");
  assert.equal(pkg.scripts["test:full"], "node scripts/run-tests.mjs", "the full suite is test:full");
  assert.ok(fs.existsSync(path.join(root, "scripts", "run-tests.mjs")));
});

test("#142 (10): a failing staging step's log keeps the command's real stdout and stderr, tail-capped", async () => {
  // tailOutput itself: caps at 200 lines, keeps the tail, notes the truncation.
  const tail = (updater as any).tailOutput as (t: string, n?: number) => string;
  assert.equal(typeof tail, "function", "tailOutput is exported");
  const many = Array.from({ length: 350 }, (_, i) => `line-${i}`).join("\n");
  const capped = tail(many);
  const cappedLines = capped.split("\n");
  assert.ok(cappedLines.length <= 202, `capped near 200 lines, got ${cappedLines.length}`);
  assert.match(cappedLines[0], /150 earlier line/);
  assert.match(capped, /line-349$/, "the LAST lines survive the cap");
  assert.equal(tail("short output"), "short output", "short output passes through untouched");
  assert.equal(tail(""), "", "empty output stays empty");

  // The real run(): a child that fails must surface its real output in the
  // error message — never just "failed". stdout AND stderr both.
  const run = (updater as any).run as (cmd: string, args: string[], opts?: object) => Promise<string>;
  let err: any;
  try {
    await run(process.execPath, ["-e", "console.log('REAL STDOUT LINE'); console.error('REAL STDERR LINE'); process.exit(3)"], { cwd: wsTmp });
  } catch (e) { err = e; }
  assert.ok(err, "the failing command rejected");
  assert.match(err.message, /REAL STDOUT LINE/, "the message keeps the child's stdout");
  assert.match(err.message, /REAL STDERR LINE/, "the message keeps the child's stderr");
  assert.match(err.message, /exit 3/, "the message names the exit code");
  assert.ok(!/^Command failed/.test(err.message), "never just 'Command failed'");
});
