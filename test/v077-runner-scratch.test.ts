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
import { spawn, spawnSync } from "node:child_process";
import * as os from "node:os";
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
  const long = path.join(parent, "x".repeat(90));
  assert.throws(
    () => mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: long } }),
    /AGENT_BRIDGE_TEST_TMP/,
  );
  assert.ok(!fs.existsSync(long), "the too-long base was not created");
  // perRunTmpDir has no OS-temp parameter and no fallback path: the CLI test
  // below proves nothing is planted in the OS temp folder.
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

// ---- v0.7.7 round 6 (review findings; owner ruling 2026-11-02: "these all
// need to be fixed and tested properly"). Every test below uses its own
// isolated base (shortDir), never the worktree's real tmp/abt.

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid as number;
const lockLines = (pid: number, startedAt: number, host: string) => `${pid}\n${startedAt}\n${host}\nfixture-token\n`;

test("(r6-1) a stale-lock takeover reclaims the dead run's numeric per-run folders before the snapshot, and says so", { timeout: 120000 }, () => {
  const base = shortDir("rc");
  fs.writeFileSync(path.join(base, "run.lock"), String(deadPid()));
  // What a SIGKILLed run leaves: its per-run folder (with a read-only
  // subfolder, as the journal fixtures make) plus a nested run's folder.
  fs.mkdirSync(path.join(base, "1", "ro"), { recursive: true });
  fs.writeFileSync(path.join(base, "1", "ro", "f.txt"), "x");
  fs.chmodSync(path.join(base, "1", "ro"), 0o555);
  fs.mkdirSync(path.join(base, "2"));
  fs.mkdirSync(path.join(base, "keep")); // not numeric: never the runner's to reclaim
  const dir = shortDir("fx");
  const { marker, fixture } = markerFixture(dir);
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 0, `the run proceeds (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(marker), "the fixture ran");
  assert.ok(!fs.existsSync(path.join(base, "1")), "the dead run's per-run folder (read-only inside) was reclaimed");
  assert.ok(!fs.existsSync(path.join(base, "2")), "every numeric folder of the dead run was reclaimed");
  assert.ok(fs.existsSync(path.join(base, "keep")), "a non-numeric entry is left alone");
  assert.equal(r.stderr.split("\n").filter((l) => /reclaimed/.test(l)).length, 1, `one reclaim line: ${r.stderr}`);
  assert.match(r.stderr, /reclaimed 2 .*\b1\b.*\b2\b/);
  assert.match(r.stdout, /temp check: 0 left behind/);
  assert.ok(!fs.existsSync(path.join(base, "run.lock")), "the lock is released");
});

for (const signal of ["SIGINT", "SIGTERM", "SIGALRM"] as const) {
  test(`(r6-1) ${signal} to a top-level runner kills its children, removes its run folder, releases the lock and exits non-zero`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX signals" : false,
  }, async () => {
    const base = shortDir("sg");
    const dir = shortDir("fx");
    const pidFile = path.join(dir, "leaf.pid");
    const fixture = path.join(dir, "hang.test.ts");
    fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("hangs", async () => { fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1000)); });\n`);
    const child = spawn(process.execPath, [runner, fixture], { cwd: root, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const exited = new Promise<{ code: number | null; sig: string | null }>((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
    let leaf = 0;
    try {
      for (let i = 0; i < 600 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(fs.existsSync(pidFile), `the hanging fixture started; out:\n${out}`);
      leaf = Number(fs.readFileSync(pidFile, "utf8"));
      child.kill(signal);
      const { code, sig } = await exited;
      assert.equal(sig, null, `the runner handled ${signal} itself instead of dying from it; out:\n${out}`);
      assert.ok(code !== 0 && code !== null, `exits non-zero (got ${code})`);
      await new Promise((r) => setTimeout(r, 300));
      let leafAlive = true;
      try { process.kill(leaf, 0); } catch { leafAlive = false; }
      assert.equal(leafAlive, false, "the test-file process was killed");
      assert.ok(!fs.existsSync(base), `the run folder, the lock and the empty base are gone (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
    } finally {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
    }
  });
}

test("(r6-2) pid reuse: a lock naming a LIVE but unrelated pid is stale when it is too old or from another host; a fresh one on this host is live", () => {
  const live = process.ppid; // alive, and not a test runner of this base
  const old = shortDir("pr");
  fs.writeFileSync(path.join(old, "run.lock"), lockLines(live, Date.now() - mod.LOCK_MAX_AGE_MS - 60000, os.hostname()));
  assert.equal(mod.liveLockHolder(old), null, "older than the maximum age: stale even though the pid is alive");
  const got = mod.acquireRunLock(old);
  assert.ok(got.release, `taken over: ${got.refusal}`);
  got.release();
  assert.ok(!fs.existsSync(path.join(old, "run.lock")), "released");

  const other = shortDir("pr");
  fs.writeFileSync(path.join(other, "run.lock"), lockLines(live, Date.now(), `${os.hostname()}-elsewhere`));
  assert.equal(mod.liveLockHolder(other), null, "another host's lock: its pid means nothing here");

  const fresh = shortDir("pr");
  fs.writeFileSync(path.join(fresh, "run.lock"), lockLines(live, Date.now(), os.hostname()));
  assert.equal(mod.liveLockHolder(fresh), live, "a fresh lock on this host with a live pid is live");
  assert.match(mod.acquireRunLock(fresh).refusal ?? "", new RegExp(`pid ${live}`));
});

test("(r6-2) the runner's own lock records its pid, start time and hostname", () => {
  const base = shortDir("pr");
  const before = Date.now();
  const got = mod.acquireRunLock(base);
  try {
    const [pid, startedAt, host] = fs.readFileSync(path.join(base, "run.lock"), "utf8").split("\n");
    assert.equal(Number(pid), process.pid);
    assert.ok(Number(startedAt) >= before && Number(startedAt) <= Date.now(), `start time recorded (${startedAt})`);
    assert.equal(host, os.hostname());
  } finally {
    got.release?.();
  }
});

test("(r6-3) two takeovers of one stale lock, interleaved: exactly one wins, and the loser never removes the winner's lock", () => {
  const base = shortDir("rc");
  const lock = path.join(base, "run.lock");
  fs.writeFileSync(lock, String(deadPid()));
  // Both runs judge the same dead lock stale. The rival (a live pid) then
  // completes its takeover BEFORE this run acts on its own stale verdict —
  // the interleaving that let both unlink and both "win".
  const rivalPid = process.ppid;
  let rival: { release?: () => void; refusal?: string } | null = null;
  const ours = mod.acquireRunLock(base, { onStale: () => { rival ??= mod.acquireRunLock(base, { pid: rivalPid }); } });
  try {
    assert.ok(rival?.release, `the rival's takeover won: ${rival?.refusal}`);
    assert.ok(ours.refusal, "this run refused instead of taking the rival's fresh lock");
    assert.match(ours.refusal, new RegExp(`pid ${rivalPid}`));
    assert.equal(fs.readFileSync(lock, "utf8").split("\n")[0], String(rivalPid), "the rival's lock is in place");
    assert.deepEqual(fs.readdirSync(base), ["run.lock"], "no set-aside copy is left behind");
  } finally {
    rival?.release?.();
    ours.release?.();
  }
});

test("(r6-4) the socket-path budget counts BYTES, so a non-ASCII folder is measured as the kernel sees it", () => {
  const dir = path.join(path.sep, "é".repeat(45)); // 46 characters, 91 bytes: 67 characters but 112 bytes with the pipe name
  const b = mod.tsxPipeBudget(dir, { platform: "darwin", euid: 501 });
  const expected = Buffer.byteLength(path.join(dir, "tsx-501", "9999999.pipe"));
  assert.equal(b.length, expected, "the length is the UTF-8 byte count");
  assert.equal(b.ok, false, `${expected} bytes is over macOS's 103`);
});
