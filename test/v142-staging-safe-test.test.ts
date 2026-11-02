// #142 items 9 and 10.
//
// Item 9: old updaters (0.7.2-0.7.6), already installed on user machines, stage
// the fixed release THEIR way once: `npm run setup && npm test` (0.7.6: with
// `-- --log ...` and AB_TEST_FILES) in a staging folder — under
// .agent-bridge/runtime/ for a per-workspace runtime, or `${home}-staging`
// (e.g. ~/.agent-bridge-staging) on the legacy shared-home layout. So the
// release's package.json `test` script must be safe and pass there. #142
// round 4: it is the integrity check EVERYWHERE (build outputs exist, versions
// match) — no path detection, never the suite, extra args ignored, nothing
// written. The full suite is `npm run test:full` (scripts/run-tests.mjs).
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
const { stagingIntegrityCheck } = testMjs as {
  stagingIntegrityCheck: (root?: string) => string | null;
};

// #113 round 3: a SHORT base — this suite can run under the runner from a
// deep worktree (dev/ab-wt-113), and a mkdtemp base under the repo's parent
// overflows the 100-byte tsx IPC socket budget, silently changing which code
// path every CLI child below takes. <repo parent>/.abt-142-<pid>- is always
// short enough, and is removed by this file's after() cleanup below.
const wsTmp = fs.mkdtempSync(path.join(path.dirname(root), `.abt-142-${process.pid}-`));
after(() => { try { fs.rmSync(wsTmp, { recursive: true, force: true }); } catch { /* best effort */ } });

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

// A staging-shaped copy of the release: scripts/test.mjs (and scripts/
// run-tests.mjs, so a delegation to the suite could resolve its spawn target —
// the point is that test.mjs must never reach it), minimal package.json files
// and placeholder build outputs.
function stagingCopy(staging: string) {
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
}

// Runs `npm test` the way an old updater does in `staging` and proves it ran
// ONLY the integrity check and wrote nothing anywhere under `watch` (the
// staging folder's parent: the runner's per-run base, <parent>/.abt, would
// land there). The env is a TOP-LEVEL one — a real old-updater machine runs
// npm test outside any runner tree.
function assertIntegrityOnly(staging: string, args: string[], extraEnv: Record<string, string> = {}) {
  const watch = path.dirname(staging);
  const before = new Set(fs.readdirSync(watch, { recursive: true }));
  const { AGENT_BRIDGE_TEST_RUN, ...env } = topLevelEnv(extraEnv) as Record<string, string>;
  const r = spawnSync("npm", ["test", ...args], { cwd: staging, encoding: "utf8", timeout: 60000, env });
  assert.equal(r.status, 0, `npm test in staging must exit 0; out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /integrity check passed/, "the run names the integrity check");
  assert.ok(!/tsx --test|run-tests|temp check|per-run tmp/.test(`${r.stdout}${r.stderr}`), "the full suite did NOT run in staging");
  const after2 = new Set(fs.readdirSync(watch, { recursive: true }));
  for (const p of after2) assert.ok(before.has(p), `nothing new written: ${p}`);
}

test("#142 (9): `npm test` in a .agent-bridge/runtime staging folder runs only the integrity check, exits 0 and leaves nothing behind", { timeout: 120000 }, () => {
  const staging = path.join(wsTmp, "ws", ".agent-bridge", "runtime", "staging-x");
  stagingCopy(staging);
  assertIntegrityOnly(staging, []);
});

// #142 round 4 (review, HIGH): old updaters on the legacy shared-home layout
// (home ~/.agent-bridge, no workspace runtime) stage into `${home}-staging` —
// a folder OUTSIDE any .agent-bridge/runtime tree — and 0.7.6 runs
// `npm test -- --log tmp/staged-smoke.log` there with AB_TEST_FILES set. The
// round-3 path detection did not recognise it and delegated to the suite.
test("#142 round 4: `npm test -- --log x` with AB_TEST_FILES in a legacy ${home}-staging folder runs only the integrity check and writes nothing", { timeout: 120000 }, () => {
  const staging = path.join(wsTmp, "legacy-home", ".agent-bridge-staging");
  stagingCopy(staging);
  const smoke = path.join(staging, "test", "smoke.test.ts");
  assertIntegrityOnly(staging, ["--", "--log", "tmp/staged-smoke.log"], { AB_TEST_FILES: smoke });
  assert.ok(!fs.existsSync(path.join(staging, "tmp")), "no log folder created");
});

// #142 round 4: the dev tree too — `node scripts/test.mjs` never delegates to
// the suite anywhere (the dev workspace and the release gate use
// `npm run test:full`), with or without the runner-child marker.
test("#142 round 4: scripts/test.mjs in the dev tree runs only the integrity check, even with AGENT_BRIDGE_TEST_RUN set", { timeout: 30000 }, () => {
  const { AGENT_BRIDGE_TEST_RUN, ...unmarked } = topLevelEnv() as Record<string, string>;
  for (const env of [unmarked, { ...unmarked, AGENT_BRIDGE_TEST_RUN: "1" }]) {
    const t = spawnSync(process.execPath, [path.join(root, "scripts", "test.mjs"), "--log", "x"], {
      cwd: root,
      encoding: "utf8",
      timeout: 20000,
      env,
    });
    assert.equal(t.status, 0, `test.mjs exits 0 on the built dev tree (got ${t.status}); out:\n${t.stdout}\n${t.stderr}`);
    assert.match(t.stdout, /integrity check passed/);
    assert.ok(!/temp check|per-run tmp|tests \d/.test(`${t.stdout}${t.stderr}`), "no suite ran");
    assert.ok(!fs.existsSync(path.join(root, "x")), "the --log arg is ignored, nothing written");
  }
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
});

// #142 round 4 (review, MEDIUM): runTestFiles gave EVERY child
// AGENT_BRIDGE_NESTED_RUNNER=1 and passed AB_TEST_FILES through, so the nested
// opt-in was always present below the top level. Now both are stripped from
// the child env (a test that needs them sets them explicitly) and every child
// carries AGENT_BRIDGE_TEST_DEPTH (0 at the top, +1 per level).
test("#142 round 4: runTestFiles strips the nested opt-in and AB_TEST_FILES from its children and passes depth + 1", { timeout: 120000 }, async () => {
  const { runTestFiles } = await import(pathToFileURL(path.join(root, "scripts", "run-tests.mjs")).href);
  const dir = fs.mkdtempSync(path.join(wsTmp, "env-"));
  const out = path.join(dir, "child-env.json");
  const fixture = path.join(dir, "env.test.ts");
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("records env", () => { fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ nested: process.env.AGENT_BRIDGE_NESTED_RUNNER ?? null, files: process.env.AB_TEST_FILES ?? null, depth: process.env.AGENT_BRIDGE_TEST_DEPTH ?? null })); });\n`);
  const myDepth = Number.parseInt(process.env.AGENT_BRIDGE_TEST_DEPTH ?? "", 10) || 0;
  const saved = { n: process.env.AGENT_BRIDGE_NESTED_RUNNER, f: process.env.AB_TEST_FILES };
  process.env.AGENT_BRIDGE_NESTED_RUNNER = "1";
  process.env.AB_TEST_FILES = fixture;
  try {
    const r = runTestFiles([fixture], { timeoutMs: 60000, stdio: "pipe", nested: true });
    assert.equal(r.status, 0, `the fixture run passes: ${JSON.stringify(r)}`);
  } finally {
    if (saved.n === undefined) delete process.env.AGENT_BRIDGE_NESTED_RUNNER; else process.env.AGENT_BRIDGE_NESTED_RUNNER = saved.n;
    if (saved.f === undefined) delete process.env.AB_TEST_FILES; else process.env.AB_TEST_FILES = saved.f;
  }
  const seen = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(seen.nested, null, "the child does not inherit AGENT_BRIDGE_NESTED_RUNNER");
  assert.equal(seen.files, null, "the child does not inherit AB_TEST_FILES");
  assert.equal(seen.depth, String(myDepth + 1), "the child's depth is this process's depth + 1");
});

// #142 round 4: depth >= 2 refuses even WITH the explicit nested opt-in and a
// file list — non-zero, one line, nothing spawned (the fixture would write a
// marker file if it ran). The hard timeout bounds the run either way.
test("#142 round 4: run-tests at AGENT_BRIDGE_TEST_DEPTH=2 refuses even with the nested opt-in, spawning nothing", { timeout: 40000 }, () => {
  const dir = fs.mkdtempSync(path.join(wsTmp, "depth-"));
  const marker = path.join(dir, "ran.txt");
  const fixture = path.join(dir, "marker.test.ts");
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("marks", () => { fs.writeFileSync(${JSON.stringify(marker)}, "ran"); });\n`);
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "run-tests.mjs"), "--log", path.join(dir, "log", "x.log")], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    env: topLevelEnv({ AGENT_BRIDGE_TEST_RUN: "1", AGENT_BRIDGE_NESTED_RUNNER: "1", AB_TEST_FILES: fixture, AGENT_BRIDGE_TEST_DEPTH: "2" }),
  });
  assert.equal(r.status, 1, `must exit 1 (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /refusing to start: .*AGENT_BRIDGE_TEST_DEPTH/, "one clear refusal line naming the depth");
  assert.ok(!fs.existsSync(marker), "the fixture never ran");
  assert.ok(!fs.existsSync(path.join(dir, "log")), "nothing written (not even the --log folder)");
  assert.ok(!/temp check|per-run tmp/.test(`${r.stdout}${r.stderr}`), "no per-run folder was made");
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
