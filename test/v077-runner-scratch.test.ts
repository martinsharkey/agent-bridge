// v0.7.7 runner scratch rules (owner rulings 2026-11-01: tests never run on
// live machines; every run uses its own scratch folder INSIDE the workspace,
// deletes it and reports "temp check: N left behind"; scratch never goes to
// the system temp folder). On 2026-11-02 a test recursion started ~70
// concurrent suites. This file pins:
//   1. the per-run base is <repo root>/tmp/abt (git-ignored), or
//      AGENT_BRIDGE_TEST_TMP — never the repo's parent folder;
//   2. no fallback to the system temp folder: a per-run folder too long for
//      tsx's IPC pipe fails the run before anything starts, with one line
//      naming AGENT_BRIDGE_TEST_TMP;
//   3. the leftover check judges only this run's own per-run folder and base;
//      new scratch in the OS temp folder (shared with every other process) is
//      a warning line, never a failure;
//   4. a lock file in the base, held by a live top-level run, makes a second
//      top-level run on the same base refuse before spawning — with no
//      AGENT_BRIDGE_* env vars at all (a rebuilt env defeats the depth guard).
// Written first and seen failing against the round-4 runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { shortDir } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(root, "scripts", "run-tests.mjs");
const mod = await import(pathToFileURL(runner).href);

// This file's own scratch: SHORT tracked folders claimed inside the runner's
// base (test/helpers/temp-dir.ts shortDir), so a child runner given one as its
// base still fits tsx's pipe budget. Removed by the helper's after() hook.
// A child env with NO runner markers at all — what a rebuilt env (or a tool
// that starts the runner from scratch) looks like. AGENT_BRIDGE_TEST_TMP is
// kept only when the caller passes it.
function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("AGENT_BRIDGE_") || k.startsWith("AB_") || k === "NODE_TEST_CONTEXT" || k === "TMPDIR" || k === "TMP" || k === "TEMP") continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function markerFixture(dir: string) {
  const marker = path.join(dir, "ran.txt");
  const fixture = path.join(dir, "marker.test.ts");
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("marks", () => { fs.writeFileSync(${JSON.stringify(marker)}, "ran"); });\n`);
  return { marker, fixture };
}

test("(1) the per-run base is <repo root>/tmp/abt, git-ignored, never the repo's parent; AGENT_BRIDGE_TEST_TMP overrides it", () => {
  const { dir } = mod.perRunTmpDir({ root, env: {} });
  try {
    assert.ok(dir.startsWith(path.join(root, "tmp", "abt") + path.sep), `the per-run folder ${dir} is under <repo root>/tmp/abt`);
    const ig = spawnSync("git", ["check-ignore", "-q", dir], { cwd: root });
    assert.equal(ig.status, 0, `${dir} is git-ignored`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const base = shortDir("ovr");
  const { dir: overridden } = mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: base } });
  assert.ok(overridden.startsWith(base + path.sep), `AGENT_BRIDGE_TEST_TMP is honoured (${overridden})`);
  fs.rmSync(overridden, { recursive: true, force: true });
});

test("(2) a per-run folder too long for tsx's pipe throws naming AGENT_BRIDGE_TEST_TMP, creating nothing and never falling back to the OS temp folder", () => {
  const parent = shortDir("long");
  const fakeOsTmp = shortDir("ost");
  const long = path.join(parent, "x".repeat(90));
  assert.throws(
    () => mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: long }, tmpdir: () => fakeOsTmp }),
    /AGENT_BRIDGE_TEST_TMP/,
  );
  assert.ok(!fs.existsSync(long), "the too-long base was not created");
  assert.deepEqual(fs.readdirSync(fakeOsTmp), [], "nothing was planted in the OS temp folder");
});

test("(2) the CLI refuses a too-long per-run folder before starting anything: one line, nothing run, nothing written", { timeout: 60000 }, () => {
  const dir = shortDir("cli");
  const fakeOsTmp = shortDir("ost");
  const { marker, fixture } = markerFixture(dir);
  const long = path.join(dir, "y".repeat(90));
  const log = path.join(dir, "log", "x.log");
  const r = spawnSync(process.execPath, [runner, fixture, "--log", log], {
    cwd: root,
    encoding: "utf8",
    timeout: 50000,
    env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: long, AGENT_BRIDGE_REAL_TMPDIR: fakeOsTmp, TMPDIR: fakeOsTmp }),
  });
  assert.equal(r.status, 1, `must exit 1 (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /AGENT_BRIDGE_TEST_TMP/, "the refusal tells the developer what to set");
  assert.equal(r.stderr.trim().split("\n").length, 1, `exactly one line: ${r.stderr}`);
  assert.ok(!fs.existsSync(marker), "the fixture never ran");
  assert.ok(!fs.existsSync(long), "the too-long base was not created");
  assert.ok(!fs.existsSync(path.dirname(log)), "the --log folder was not created");
  assert.deepEqual(fs.readdirSync(fakeOsTmp), [], "nothing was planted in the OS temp folder");
});

test("(3) new scratch in the OS temp folder is a WARNING, never a failure: the check judges only this run's folder and base", { timeout: 120000 }, () => {
  const base = shortDir("b");
  const fakeOsTmp = shortDir("ost");
  const dir = shortDir("fx");
  const fixture = path.join(dir, "planter.test.ts");
  // Another process (a parallel run, any tool) drops an ab- folder in the OS
  // temp folder while this run is in flight.
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("someone else's scratch appears", () => { fs.mkdirSync(${JSON.stringify(path.join(fakeOsTmp, "ab-planted-elsewhere"))}); });\n`);
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    timeout: 110000,
    env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base, AGENT_BRIDGE_REAL_TMPDIR: fakeOsTmp, TMPDIR: fakeOsTmp }),
  });
  assert.equal(r.status, 0, `the run passes (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /temp check: 0 left behind/);
  assert.match(r.stderr, /temp warning: .*ab-planted-elsewhere/, "the OS temp entry is named on a warning line");
});

test("(4) a second top-level run on a base locked by a LIVE run refuses before spawning, with no runner env vars", { timeout: 60000 }, () => {
  const base = shortDir("lk");
  fs.writeFileSync(path.join(base, "run.lock"), String(process.pid)); // this process: alive
  const dir = shortDir("fx");
  const { marker, fixture } = markerFixture(dir);
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    timeout: 50000,
    env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }),
  });
  assert.equal(r.status, 1, `must exit 1 (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, new RegExp(`refusing to start: .*${process.pid}`), "one clear line naming the live run's pid");
  assert.ok(!fs.existsSync(marker), "the fixture never ran");
  assert.deepEqual(fs.readdirSync(base), ["run.lock"], "no per-run folder was made and the live lock is untouched");
  assert.equal(fs.readFileSync(path.join(base, "run.lock"), "utf8"), String(process.pid));
});

test("(4) a stale lock from a dead pid is taken over; the run releases it and removes its empty base", { timeout: 120000 }, () => {
  const base = shortDir("st");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(path.join(base, "run.lock"), String(dead));
  const dir = shortDir("fx");
  const { marker, fixture } = markerFixture(dir);
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    timeout: 110000,
    env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }),
  });
  assert.equal(r.status, 0, `the run proceeds (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(marker), "the fixture ran");
  assert.match(r.stdout, /temp check: 0 left behind/);
  assert.ok(!fs.existsSync(base), "the lock is released and the empty base removed");
});

// The 2026-11-02 shape: a test (or a tool it starts) launches the runner with
// a rebuilt env — no depth, no run marker — on the default base, while the
// outer run is alive. Only meaningful under the runner, which holds the lock.
test("(4) under a live runner, a runner started with a rebuilt env on the same base refuses", {
  timeout: 60000,
  skip: process.env.AGENT_BRIDGE_TEST_RUN === "1" ? false : "only under scripts/run-tests.mjs (the outer run holds the base's lock)",
}, () => {
  const dir = shortDir("fx");
  const { marker, fixture } = markerFixture(dir);
  const keep = process.env.AGENT_BRIDGE_TEST_TMP?.trim() ? { AGENT_BRIDGE_TEST_TMP: process.env.AGENT_BRIDGE_TEST_TMP } : {};
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    timeout: 50000,
    env: cleanEnv(keep),
  });
  assert.equal(r.status, 1, `must exit 1 (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /refusing to start/);
  assert.ok(!fs.existsSync(marker), "the fixture never ran");
});
