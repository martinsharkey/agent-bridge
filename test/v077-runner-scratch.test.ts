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
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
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


// ---- v0.7.7 rounds 6 to 8 (review findings; owner ruling 2026-11-02:
// "these all need to be fixed and tested properly"). Round 8: every run owns
// one folder in the base and deletes only that one; a dead run's leftover is
// warned about and deleted only once its pid is dead AND it is over 24 h old.
// Every test below uses its own isolated base (shortDir), never the
// worktree's real tmp/abt.

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid as number;
// The marker the runner writes into a base it creates itself (round 7):
// only such a base is ever scanned for leftovers.
const BASE_MARKER = ".agent-bridge-test-base";
const HOUR = 3600 * 1000;
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
/** Whether any process of group `pgid` exists (process.kill(-pgid, 0) throws ESRCH when none does). */
const groupAlive = (pgid: number) => {
  try { process.kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The per-run folders (all-digit names) in a base. */
const runFolders = (base: string) => (fs.existsSync(base) ? fs.readdirSync(base).filter((n) => /^\d+$/.test(n)).sort() : []);

/** A marked base (as the runner makes it) inside a tracked short folder. */
function markedBase(tag: string) {
  const base = path.join(shortDir(tag), "b");
  fs.mkdirSync(base);
  fs.writeFileSync(path.join(base, BASE_MARKER), "");
  return base;
}

/** A run folder as a runner leaves it: its owner file (pid, start time, and the tests' process group when given), both it and the folder dated `ageMs` ago. */
function plantRunFolder(base: string, name: string, pid: number, ageMs: number, pgid?: number) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  const start = Date.now() - ageMs;
  fs.writeFileSync(path.join(dir, mod.OWNER_NAME), `${pid}\n${start}\n${pgid ? `${pgid}\n` : ""}`);
  fs.utimesSync(dir, new Date(start), new Date(start));
  return dir;
}

function hangingFixture(dir: string, { trapTerm = false } = {}) {
  const pidFile = path.join(dir, "leaf.pid");
  const fixture = path.join(dir, "hang.test.ts");
  const trap = trapTerm ? `process.on("SIGTERM", () => {}); ` : "";
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("hangs", async () => { ${trap}fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1000)); });\n`);
  return { pidFile, fixture };
}

async function waitForFile(file: string) {
  for (let i = 0; i < 600 && !fs.existsSync(file); i++) await sleep(100);
  return fs.existsSync(file);
}

/** Starts the runner CLI on `fixture` over `base`, collecting its output. */
function startRunner(fixture: string, base: string, opts: { detached?: boolean; extraEnv?: Record<string, string> } = {}) {
  const child = spawn(process.execPath, [runner, fixture], { cwd: root, detached: opts.detached ?? false, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base, ...(opts.extraEnv ?? {}) }), stdio: ["ignore", "pipe", "pipe"] });
  const log = { out: "" };
  child.stdout.on("data", (d) => { log.out += d; });
  child.stderr.on("data", (d) => { log.out += d; });
  const exited = new Promise<{ code: number | null; sig: string | null; at: number }>((resolve) => child.on("exit", (code, sig) => resolve({ code, sig, at: Date.now() })));
  return { child, log, exited };
}

const SIGNAL_EXIT: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143, SIGALRM: 142, SIGQUIT: 131 };
const signalExit = (sig: string) => SIGNAL_EXIT[sig] ?? 128 + (os.constants.signals as Record<string, number>)[sig];

test("(r8-a) two runs in one base at once (the lock bypassed through a stale lock) never delete each other's folders", {
  timeout: 180000,
  skip: process.platform === "win32" ? "POSIX signals" : false,
}, async () => {
  const base = path.join(shortDir("tw"), "b"); // made by the runner: carries the marker
  const { pidFile, fixture } = hangingFixture(shortDir("fx"));
  const a = startRunner(fixture, base);
  let leaf = 0;
  try {
    assert.ok(await waitForFile(pidFile), `run A started; out:\n${a.log.out}`);
    leaf = Number(fs.readFileSync(pidFile, "utf8"));
    const [aName] = runFolders(base);
    assert.ok(aName, "run A has its folder");
    const aDir = path.join(base, aName);
    assert.equal(fs.readFileSync(path.join(aDir, mod.OWNER_NAME), "utf8").split("\n")[0], String(a.child.pid), "run A's folder names its runner's pid");
    // The rare double run: run A's lock now looks like a dead run's.
    fs.writeFileSync(path.join(base, "run.lock"), String(deadPid()));
    const { marker, fixture: next } = markerFixture(shortDir("fx"));
    const r = spawnSync(process.execPath, [runner, next], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
    assert.equal(r.status, 0, `run B proceeds (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
    assert.ok(fs.existsSync(marker), "run B's fixture ran");
    assert.match(r.stdout, /temp check: 0 left behind/);
    assert.doesNotMatch(r.stderr, /WARNING/, "run A's folder (live pid) is not a leftover");
    assert.ok(fs.existsSync(path.join(aDir, mod.OWNER_NAME)), "run B never deleted run A's folder");
    assert.deepEqual(runFolders(base), [aName], "run B removed only its own folder");
    assert.ok(alive(leaf), "run A's test is still running");
    a.child.kill("SIGINT");
    const { code } = await a.exited;
    assert.equal(code, 130, `run A exits 128 + SIGINT; out:\n${a.log.out}`);
    assert.ok(!fs.existsSync(base), `run A removed its own folder and the empty base (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
  } finally {
    try { a.child.kill("SIGKILL"); } catch { /* gone */ }
    if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
  }
});

test("(r8-a) a lock whose pid is ALIVE is never taken over, whatever start time it records: the run refuses naming the lock and AGENT_BRIDGE_TEST_TMP, and the live run's folder survives", { timeout: 60000 }, () => {
  const base = markedBase("lv");
  const content = `${process.ppid}\n${Date.now() - 7 * HOUR}\n`;
  const lock = path.join(base, "run.lock");
  fs.writeFileSync(lock, content);
  const live = plantRunFolder(base, "1", process.ppid, 30 * HOUR);
  const { marker, fixture } = markerFixture(shortDir("fx"));
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 50000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 1, `must refuse (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, new RegExp(`refusing to start: .*pid ${process.ppid}`));
  assert.ok(r.stderr.includes(lock), `the refusal names the lock file: ${r.stderr}`);
  assert.match(r.stderr, /AGENT_BRIDGE_TEST_TMP/);
  assert.ok(!fs.existsSync(marker), "the fixture never ran");
  assert.ok(fs.existsSync(path.join(live, mod.OWNER_NAME)), "the live run's folder survives");
  assert.equal(fs.readFileSync(lock, "utf8"), content, "the live lock is untouched");
});

test("(r8-a) the lock is one exclusive create holding pid and start time; a dead or old empty lock is replaced once; a fresh empty one is live; release never removes another run's lock", () => {
  const src = fs.readFileSync(runner, "utf8");
  assert.ok(!/(?<!un)linkSync/.test(src), "no hard links (fs.linkSync) remain in the runner");
  const base = shortDir("lu");
  const lock = path.join(base, "run.lock");
  const t0 = Date.now();
  const got = mod.acquireRunLock(base);
  try {
    assert.ok(got.release, `a free base is locked: ${got.refusal}`);
    const [pid, start] = fs.readFileSync(lock, "utf8").split("\n");
    assert.equal(Number(pid), process.pid);
    assert.ok(Number(start) >= t0 && Number(start) <= Date.now(), `the start time follows the pid (${start})`);
    assert.deepEqual(fs.readdirSync(base), ["run.lock"], "no other file is made");
    const again = mod.acquireRunLock(base);
    assert.ok(again.refusal?.includes(lock) && /AGENT_BRIDGE_TEST_TMP/.test(again.refusal), `a live lock refuses, naming it: ${again.refusal}`);
  } finally {
    got.release?.();
  }
  assert.deepEqual(fs.readdirSync(base), [], "released");
  fs.writeFileSync(lock, String(deadPid()));
  const stale = mod.acquireRunLock(base);
  assert.ok(stale.release, `a dead pid's lock is replaced: ${stale.refusal}`);
  fs.writeFileSync(lock, "someone else's\n"); // another run replaced it meanwhile
  stale.release();
  assert.equal(fs.readFileSync(lock, "utf8"), "someone else's\n", "release leaves another run's lock alone");
  fs.writeFileSync(lock, "");
  const fresh = mod.acquireRunLock(base);
  assert.ok(fresh.refusal, "an empty lock under 60 s old is live");
  assert.equal(fs.readFileSync(lock, "utf8"), "", "and untouched");
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(lock, old, old);
  const taken = mod.acquireRunLock(base);
  assert.ok(taken.release, `an empty lock over 60 s old is replaced: ${taken.refusal}`);
  taken.release();
  assert.deepEqual(fs.readdirSync(base), [], "released");
});

test("(r8-b/r9-2) leftovers: measured dead (pid and process group gone) is deleted at once; unmeasurable (no group recorded, or no owner file) is kept under 24 h and deleted over it; a live run's folder and a folder mid-creation are not named", {
  timeout: 120000,
  skip: process.platform === "win32" ? "POSIX process groups (win32 keeps the 24 h rule for every leftover)" : false,
}, () => {
  const base = markedBase("lo");
  const young = plantRunFolder(base, "1", deadPid(), 2 * HOUR); // no group recorded: unmeasurable
  const old = plantRunFolder(base, "2", deadPid(), 25 * HOUR);
  fs.mkdirSync(path.join(old, "ro"));
  fs.chmodSync(path.join(old, "ro"), 0o555); // a read-only subfolder, as the journal fixtures make
  fs.utimesSync(old, new Date(Date.now() - 25 * HOUR), new Date(Date.now() - 25 * HOUR));
  const live = plantRunFolder(base, "3", process.pid, 10 * HOUR);
  const ownerless = path.join(base, "4");
  fs.mkdirSync(ownerless);
  fs.utimesSync(ownerless, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
  const creating = path.join(base, "5"); // a run between its mkdir and its owner file
  fs.mkdirSync(creating);
  const gone = plantRunFolder(base, "6", deadPid(), 2 * HOUR, deadPid()); // pid and group both gone: measured not in use
  const { marker, fixture } = markerFixture(shortDir("fx"));
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 0, `leftover warnings never fail the run (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(marker), "the fixture ran");
  assert.match(r.stdout, /temp check: 0 left behind/);
  const warnings = r.stderr.split("\n").filter((l) => l.startsWith("WARNING"));
  assert.equal(warnings.length, 4, `one WARNING line per dead leftover:\n${r.stderr}`);
  const lineFor = (dir: string) => warnings.find((l) => l.includes(`${dir} `)) ?? "";
  assert.match(lineFor(young), /2\.0 h old.*kept/, `the young unmeasurable folder is named with its age and kept: ${lineFor(young)}`);
  assert.match(lineFor(old), /25\.0 h old.*deleted/, `the old dead folder is named with its age and deleted: ${lineFor(old)}`);
  assert.match(lineFor(ownerless), /kept/, `an ownerless folder under 24 h is kept: ${lineFor(ownerless)}`);
  assert.match(lineFor(gone), /2\.0 h old.*deleted/, `a measured-dead folder is deleted at once, whatever its age: ${lineFor(gone)}`);
  assert.equal(lineFor(live), "", "a live run's folder under 24 h is not named");
  assert.equal(lineFor(creating), "", "a folder under a minute old with no owner file is a run mid-creation: not named");
  assert.ok(fs.existsSync(young), "the unmeasurable dead run's folder under 24 h is kept (its orphans may still use it)");
  assert.ok(!fs.existsSync(old), "the dead run's folder over 24 h is deleted, read-only subfolder and all");
  assert.ok(!fs.existsSync(gone), "the measured-dead folder is deleted");
  assert.ok(fs.existsSync(path.join(live, mod.OWNER_NAME)), "a live pid's folder is kept");
  assert.ok(fs.existsSync(ownerless), "an ownerless folder under 24 h is kept");
  assert.deepEqual(runFolders(base), ["1", "3", "4", "5"], "the run removed only its own folder and the dead ones");
});

// Round 9: SIGUSR1/SIGUSR2 too (unhandled, SIGUSR2 killed the runner outright
// and SIGUSR1 started Node's inspector while the run went on).
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM", "SIGQUIT", "SIGUSR1", "SIGUSR2"] as const) {
  test(`(r8-c/r9-1) ${signal} to a top-level runner ends its tests, removes only its own folder and exits 128 + ${signal}`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX signals" : false,
  }, async () => {
    const base = markedBase("sg");
    const other = plantRunFolder(base, "1", process.pid, 0); // a live run's folder beside this run's
    const { pidFile, fixture } = hangingFixture(shortDir("fx"));
    const run = startRunner(fixture, base, { extraEnv: { AGENT_BRIDGE_TEST_TIMEOUT_MS: "20000" } });
    let leaf = 0;
    try {
      assert.ok(await waitForFile(pidFile), `the hanging fixture started; out:\n${run.log.out}`);
      leaf = Number(fs.readFileSync(pidFile, "utf8"));
      assert.equal(runFolders(base).length, 2, "this run made its own folder beside the other");
      run.child.kill(signal);
      const ended = await Promise.race([run.exited, sleep(30000).then(() => null)]);
      assert.ok(ended, `the runner ended within 30 s of ${signal}; out:\n${run.log.out}`);
      const { code, sig } = ended;
      assert.equal(sig, null, `the runner handled ${signal} itself instead of dying from it; out:\n${run.log.out}`);
      assert.equal(code, signalExit(signal), `exits 128 + ${signal}; out:\n${run.log.out}`);
      await sleep(300);
      assert.equal(alive(leaf), false, "the test-file process was ended");
      assert.deepEqual(runFolders(base), ["1"], "only this run's own folder was removed");
      assert.ok(fs.existsSync(path.join(other, mod.OWNER_NAME)), "the other run's folder is untouched");
      assert.ok(!fs.existsSync(path.join(base, "run.lock")), "the lock is released");
    } finally {
      try { run.child.kill("SIGKILL"); } catch { /* gone */ }
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
    }
  });
}

for (const second of [false, true]) {
  test(`(r8-c) a test that ignores SIGTERM is SIGKILLed ${second ? "at once on a second signal" : "5 s after the first signal"}; the run still exits 143 and removes its folder`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX signals" : false,
  }, async () => {
    const base = path.join(shortDir("tk"), "b");
    const { pidFile, fixture } = hangingFixture(shortDir("fx"), { trapTerm: true });
    const run = startRunner(fixture, base, { extraEnv: { AGENT_BRIDGE_TEST_TIMEOUT_MS: "90000" } });
    let leaf = 0;
    try {
      assert.ok(await waitForFile(pidFile), `the hanging fixture started; out:\n${run.log.out}`);
      leaf = Number(fs.readFileSync(pidFile, "utf8"));
      const t0 = Date.now();
      run.child.kill("SIGTERM");
      if (second) { await sleep(500); run.child.kill("SIGTERM"); }
      const timedOut = sleep(30000).then(() => null);
      const ended = await Promise.race([run.exited, timedOut]);
      assert.ok(ended, `the runner ended within 30 s of the first signal; out:\n${run.log.out}`);
      const took = ended.at - t0;
      if (second) assert.ok(took < 4000, `the second signal escalates at once (${took} ms)`);
      else assert.ok(took >= 4500, `the first signal waits about 5 s before escalating (${took} ms)`);
      assert.equal(ended.code, 143, `exits 128 + SIGTERM; out:\n${run.log.out}`);
      await sleep(500);
      assert.equal(alive(leaf), false, `the SIGTERM-ignoring test process was killed; out:\n${run.log.out}`);
      assert.ok(!fs.existsSync(base), `the run's folder, lock and base are gone (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
    } finally {
      try { run.child.kill("SIGKILL"); } catch { /* gone */ }
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
    }
  });
}

for (const signal of ["SIGKILL", "SIGINT"] as const) {
  test(`(r7-2/r8) ${signal} to the runner's process group: ${signal === "SIGINT" ? "the runner forwards it to its tests' own group and cleans up" : "the runner dies uncaught; the next run warns about its folder and keeps it"}`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX process groups" : false,
  }, async () => {
    const base = path.join(shortDir("gp"), "b"); // made by the runner: carries the marker
    const { pidFile, fixture } = hangingFixture(shortDir("fx"));
    // detached: the runner leads its own group, so this test can signal the
    // whole group the way a terminal or a tool does. Round 8: the tests run in
    // a group of their own (so the runner can SIGKILL all of them), so only
    // the runner gets this signal.
    const run = startRunner(fixture, base, { detached: true, extraEnv: { AGENT_BRIDGE_TEST_TIMEOUT_MS: "30000" } });
    let leaf = 0;
    let pgid = 0;
    try {
      assert.ok(await waitForFile(pidFile), `the hanging fixture started; out:\n${run.log.out}`);
      leaf = Number(fs.readFileSync(pidFile, "utf8"));
      process.kill(-(run.child.pid as number), signal);
      const { code } = await run.exited;
      await sleep(500);
      if (signal === "SIGINT") {
        assert.equal(alive(leaf), false, `the runner ended its tests; out:\n${run.log.out}`);
        assert.equal(code, 130, `exits 128 + SIGINT; out:\n${run.log.out}`);
        assert.ok(!fs.existsSync(base), `the run folder, lock and base are gone (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
      } else {
        // The killed runner could not clean up, and its tests (their own
        // group) run on: a hanging test keeps its process alive past the
        // per-test timeout. Round 9: the owner file records that group, so
        // the next run MEASURES it alive and keeps the folder without a
        // warning; once the group is gone, the next run deletes the folder.
        const [killed] = runFolders(base);
        assert.ok(killed, "the killed run's folder is still there");
        assert.ok(fs.existsSync(path.join(base, BASE_MARKER)), "the runner marked the base it created");
        pgid = Number(fs.readFileSync(path.join(base, killed, mod.OWNER_NAME), "utf8").split("\n")[2]);
        assert.ok(pgid > 0, "the owner file records the tests' process group");
        const again = () => {
          const { marker, fixture: next } = markerFixture(shortDir("fx"));
          const r = spawnSync(process.execPath, [runner, next], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
          assert.equal(r.status, 0, `the next run proceeds; out:\n${r.stdout}\n${r.stderr}`);
          assert.ok(fs.existsSync(marker), "the next run's fixture ran");
          return r;
        };
        const kept = again();
        assert.doesNotMatch(kept.stderr, /WARNING/, "a folder whose tests are still running is in use: not named");
        assert.deepEqual(runFolders(base), [killed], "the killed run's folder is kept; the next run removed its own");
        process.kill(-pgid, "SIGKILL");
        for (let i = 0; i < 100 && groupAlive(pgid); i++) await sleep(100);
        assert.equal(groupAlive(pgid), false, "the orphaned tests are gone");
        const swept = again();
        assert.match(swept.stderr, new RegExp(`WARNING.*${path.join(base, killed).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*deleted`));
        assert.deepEqual(runFolders(base), [], "once its tests are gone, the next run deletes the leftover at once");
      }
    } finally {
      try { process.kill(-(run.child.pid as number), "SIGKILL"); } catch { /* gone */ }
      if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
    }
  });
}

test("(r7-4) a user AGENT_BRIDGE_TEST_TMP folder without the runner's marker is never scanned: its numeric folder survives a stale lock", { timeout: 120000 }, () => {
  const base = shortDir("us");
  fs.writeFileSync(path.join(base, "run.lock"), String(deadPid()));
  fs.mkdirSync(path.join(base, "7"));
  fs.writeFileSync(path.join(base, "7", "theirs.txt"), "another tool's data");
  const old = new Date(Date.now() - 48 * HOUR);
  fs.utimesSync(path.join(base, "7"), old, old);
  const { marker, fixture } = markerFixture(shortDir("fx"));
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 0, `the run proceeds (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(marker), "the fixture ran");
  assert.ok(fs.existsSync(path.join(base, "7", "theirs.txt")), "the folder the runner did not make is untouched");
  assert.doesNotMatch(r.stderr, /WARNING|reclaimed/);
  assert.ok(!fs.existsSync(path.join(base, BASE_MARKER)), "a folder the runner did not create is never marked");
  assert.match(r.stdout, /temp check: 0 left behind/);
  assert.deepEqual(fs.readdirSync(base), ["7"], "only the user's folder is left");
});

test("(r6-4) the socket-path budget counts BYTES, so a non-ASCII folder is measured as the kernel sees it", () => {
  const dir = path.join(path.sep, "é".repeat(45)); // 46 characters, 91 bytes: 67 characters but 112 bytes with the pipe name
  const b = mod.tsxPipeBudget(dir, { platform: "darwin", euid: 501 });
  const expected = Buffer.byteLength(path.join(dir, "tsx-501", "9999999.pipe"));
  assert.equal(b.length, expected, "the length is the UTF-8 byte count");
  assert.equal(b.ok, false, `${expected} bytes is over macOS's 103`);
});

// ---- v0.7.7 round 9 (review; owner ruling 2026-11-02: "these all need to be
// fixed and tested properly"). Written first and seen failing on the round-8
// runner. Every test uses its own isolated base and kills what it starts.

// node:fs as a CommonJS object: patching it and calling syncBuiltinESMExports()
// (Node docs, module.syncBuiltinESMExports: "updates all the live bindings for
// builtin ES Modules to match the properties of the CommonJS exports") lets a
// test watch or interpose on the runner's own fs calls.
const cjsFs = createRequire(import.meta.url)("node:fs") as typeof fs;
function patchFs<K extends keyof typeof fs>(name: K, wrap: (real: (typeof fs)[K]) => (typeof fs)[K]) {
  const real = cjsFs[name];
  (cjsFs as any)[name] = wrap(real);
  syncBuiltinESMExports();
  return () => { (cjsFs as any)[name] = real; syncBuiltinESMExports(); };
}

for (const mode of ["throw", "reject", "exit"] as const) {
  test(`(r9-1) a runner that ${mode === "throw" ? "throws (uncaught exception)" : mode === "reject" ? "has an unhandled rejection" : "calls process.exit"} after spawning SIGKILLs its tests' group, removes its folder, releases its lock and exits non-zero`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX process groups" : false,
  }, async () => {
    const base = path.join(shortDir("cr"), "b"); // made by the runner: carries the marker
    const { pidFile, fixture } = hangingFixture(shortDir("fx"), { trapTerm: true });
    // The env-gated test hook: the runner fails this way once the fixture's pid file exists.
    // Round 10: the hook works only in a runner started from a test (depth >= 1).
    const run = startRunner(fixture, base, { extraEnv: { AGENT_BRIDGE_TEST_CRASH: `${mode}:${pidFile}`, AGENT_BRIDGE_TEST_DEPTH: "1", AGENT_BRIDGE_TEST_TIMEOUT_MS: "20000" } });
    let leaf = 0;
    let pgid = 0;
    try {
      // The group id is written right after the spawn, long before the
      // fixture starts (and the hook fires): read it first.
      for (let i = 0; i < 300 && !pgid; i++) {
        const [own] = runFolders(base);
        try { if (own) pgid = Number(fs.readFileSync(path.join(base, own, mod.OWNER_NAME), "utf8").split("\n")[2]) || 0; } catch { /* not written yet */ }
        if (!pgid) await sleep(20);
      }
      assert.ok(await waitForFile(pidFile), `the hanging fixture started; out:\n${run.log.out}`);
      leaf = Number(fs.readFileSync(pidFile, "utf8"));
      const ended = await Promise.race([run.exited, sleep(15000).then(() => null)]);
      assert.ok(ended, `the runner failed within 15 s of the hook; out:\n${run.log.out}`);
      assert.equal(ended.sig, null, `the runner exited, not killed by a signal; out:\n${run.log.out}`);
      assert.equal(ended.code, mode === "exit" ? 3 : 1, `exits non-zero; out:\n${run.log.out}`);
      assert.match(run.log.out, /test hook/, `the crash came from the hook; out:\n${run.log.out}`);
      await sleep(500);
      assert.ok(pgid > 0, "the owner file recorded the tests' process group");
      assert.equal(alive(leaf), false, `no test process outlives the runner (it ignores SIGTERM); out:\n${run.log.out}`);
      for (let i = 0; i < 50 && groupAlive(pgid); i++) await sleep(100);
      assert.equal(groupAlive(pgid), false, "the whole test group is gone");
      assert.ok(!fs.existsSync(base), `the run's folder, lock and base are gone (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
    } finally {
      try { run.child.kill("SIGKILL"); } catch { /* gone */ }
      if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
    }
  });
}

test("(r9-2) a leftover whose runner pid is dead but whose process group is alive is kept without a warning; once the group is gone, the next run deletes it", {
  timeout: 180000,
  skip: process.platform === "win32" ? "POSIX process groups" : false,
}, async () => {
  const base = markedBase("pg");
  // detached: the sleeper leads a group of its own (its pid is the group id),
  // standing in for a dead runner's orphaned tests.
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const sleeperGone = new Promise((r) => sleeper.on("exit", r));
  const pgid = sleeper.pid as number;
  try {
    const dir = plantRunFolder(base, "1", deadPid(), 2 * HOUR, pgid);
    const go = () => {
      const { marker, fixture } = markerFixture(shortDir("fx"));
      const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
      assert.equal(r.status, 0, `the run passes (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
      assert.ok(fs.existsSync(marker), "the fixture ran");
      assert.match(r.stdout, /temp check: 0 left behind/);
      return r;
    };
    const first = go();
    assert.ok(fs.existsSync(path.join(dir, mod.OWNER_NAME)), "a folder whose test group is alive is kept");
    assert.ok(!first.stderr.includes(dir), `and not named (it is in use): ${first.stderr}`);
    process.kill(-pgid, "SIGKILL");
    await sleeperGone; // reaped: no zombie left in the group
    const second = go();
    assert.ok(!fs.existsSync(dir), `once the group is gone the leftover is deleted at once (no 24 h wait): ${second.stderr}`);
    assert.match(second.stderr, /WARNING: .*deleted/);
  } finally {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ }
  }
});

test("(r9-3) the run folder is removed with rmSync's own retries (EBUSY on Windows), never one attempt", () => {
  const dir = shortDir("rt");
  let opts: fs.RmOptions | undefined;
  const restore = patchFs("rmSync", (real) => ((p: fs.PathLike, o?: fs.RmOptions) => { if (p === dir) opts = o; return real(p, o); }) as typeof fs.rmSync);
  try {
    mod.restoreWriteAndRemove(dir);
  } finally {
    restore();
  }
  assert.ok(opts, "rmSync was called for the folder");
  assert.equal(opts.recursive, true);
  assert.ok((opts.maxRetries ?? 0) >= 1, `maxRetries is set (${opts.maxRetries})`);
  assert.ok((opts.retryDelay ?? 0) > 0, `retryDelay is set (${opts.retryDelay})`);
  assert.ok(!fs.existsSync(dir), "and the folder is gone");
});

test("(r9-4) a leftover judged in use but over 24 h old gets a WARNING that its pid may be reused and how to remove it by hand; it is never deleted", { timeout: 120000 }, () => {
  const base = markedBase("ru");
  const dir = plantRunFolder(base, "1", process.pid, 30 * HOUR); // this process: alive
  const { marker, fixture } = markerFixture(shortDir("fx"));
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 0, `the warning never fails the run (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(marker), "the fixture ran");
  const line = r.stderr.split("\n").find((l) => l.startsWith("WARNING") && l.includes(`${dir} `)) ?? "";
  assert.match(line, /30\.0 h old/, `the line names the folder and its age: ${r.stderr}`);
  assert.match(line, /reused/, `the line says the pid may be reused: ${line}`);
  assert.match(line, /if no test run is active.*by hand/, `the line says how to remove it by hand: ${line}`);
  assert.ok(fs.existsSync(path.join(dir, mod.OWNER_NAME)), "the folder is never deleted automatically");
});

test("(r9-5/r10-6) the end-of-run check ignores another run's folder in the base (owner file naming a live pid that is not this run's, or no owner file yet and under a minute old) but names every stray, numeric or not", { timeout: 120000 }, () => {
  const base = path.join(shortDir("jd"), "b"); // made by the runner
  const dir = shortDir("fx");
  const fixture = path.join(dir, "plant.test.ts");
  const other = path.join(base, "90"); // another run's folder: its owner file names a live pid (this test process), not the runner's
  const creating = path.join(base, "91"); // a run between its mkdir and its owner file
  const deadOwner = path.join(base, "92"); // a stray: its owner file names a pid that is not running
  const oldBare = path.join(base, "93"); // a stray: no owner file and over a minute old
  const stray = path.join(base, "stray.txt"); // this run's own leftover
  const old = Math.floor((Date.now() - 5 * 60 * 1000) / 1000);
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport * as fs from "node:fs";\ntest("plants", () => {\n  fs.mkdirSync(${JSON.stringify(other)});\n  fs.writeFileSync(${JSON.stringify(path.join(other, mod.OWNER_NAME))}, "${process.pid}\\n${Date.now()}\\n");\n  fs.mkdirSync(${JSON.stringify(creating)});\n  fs.mkdirSync(${JSON.stringify(deadOwner)});\n  fs.writeFileSync(${JSON.stringify(path.join(deadOwner, mod.OWNER_NAME))}, "${deadPid()}\\n${Date.now()}\\n");\n  fs.mkdirSync(${JSON.stringify(oldBare)});\n  fs.utimesSync(${JSON.stringify(oldBare)}, ${old}, ${old});\n  fs.writeFileSync(${JSON.stringify(stray)}, "x");\n});\n`);
  const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
  assert.equal(r.status, 1, `this run's own leftovers fail the run (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /temp check: 3 left behind/, `exactly three leftovers: ${r.stderr}`);
  for (const p of [stray, deadOwner, oldBare]) assert.ok(r.stderr.includes(`${p}\n`), `${p} is named: ${r.stderr}`);
  assert.ok(!r.stderr.includes(`${other}\n`) && !r.stderr.includes(`${creating}\n`), `the other runs' folders are not named: ${r.stderr}`);
  assert.ok(fs.existsSync(path.join(other, mod.OWNER_NAME)) && fs.existsSync(creating), "the other runs' folders are untouched");
  assert.ok(fs.existsSync(path.join(base, BASE_MARKER)), "the base keeps its marker while anything is left in it");
});

test("(r9-5) the base is judged while the run still holds its lock", { timeout: 120000 }, () => {
  const base = path.join(shortDir("lh"), "b");
  const { marker, fixture } = markerFixture(shortDir("fx"));
  const lock = path.join(base, mod.LOCK_NAME);
  const seen: boolean[] = [];
  const saved = process.env.AGENT_BRIDGE_TEST_TMP;
  process.env.AGENT_BRIDGE_TEST_TMP = base; // its own free base: a top-level run that takes the lock
  const restore = patchFs("readdirSync", (real) => (function (this: unknown, p: fs.PathLike, ...rest: unknown[]) {
    if (p === base) seen.push(cjsFs.existsSync(lock));
    return (real as any).call(this, p, ...rest);
  }) as typeof fs.readdirSync);
  let r: { tempCheck: string; status: number | null };
  try {
    r = mod.runTestFiles([fixture], { timeoutMs: 60000, stdio: "pipe" });
  } finally {
    restore();
    if (saved === undefined) delete process.env.AGENT_BRIDGE_TEST_TMP; else process.env.AGENT_BRIDGE_TEST_TMP = saved;
  }
  assert.equal(r.status, 0, "the run passes");
  assert.ok(fs.existsSync(marker), "the fixture ran");
  assert.equal(r.tempCheck, "clean");
  assert.ok(seen.length >= 2, `the base was read before and after the tests (${seen.length} reads)`);
  assert.deepEqual(seen, seen.map(() => true), `every read of the base happened while the lock was held: ${JSON.stringify(seen)}`);
  assert.ok(!fs.existsSync(base), "the lock is released and the empty base removed after the judgement");
});

test("(r9-5) base removal: the marker goes only with the base; if an entry appears before the rmdir, the marker is put back", () => {
  const empty = markedBase("rm");
  assert.equal(mod.removeBaseIfEmpty(empty), true, "an empty marked base is removed");
  assert.ok(!fs.existsSync(empty));
  const racing = markedBase("rm");
  const late = path.join(racing, "5"); // another run's folder, made between the marker's unlink and the rmdir
  const restore = patchFs("rmdirSync", (real) => ((p: fs.PathLike, o?: fs.RmDirOptions) => {
    if (p === racing && !cjsFs.existsSync(late)) cjsFs.mkdirSync(late);
    return real(p, o);
  }) as typeof fs.rmdirSync);
  try {
    assert.equal(mod.removeBaseIfEmpty(racing), false, "the base is not removed");
  } finally {
    restore();
  }
  assert.ok(fs.existsSync(late), "the other run's folder is untouched");
  assert.ok(fs.existsSync(path.join(racing, BASE_MARKER)), "the marker is put back, so the base is still swept");
  const plain = shortDir("rm");
  fs.writeFileSync(path.join(plain, "theirs.txt"), "");
  assert.equal(mod.removeBaseIfEmpty(plain), false);
  assert.ok(!fs.existsSync(path.join(plain, BASE_MARKER)), "a base without the marker is never marked");
});

test("(r9-6) no dead code: perRunTmpDir returns only the folder, and the unused 'workspace' base tag is gone", () => {
  const base = shortDir("dc");
  const got = mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: base } });
  assert.deepEqual(Object.keys(got), ["dir"]);
  const src = fs.readFileSync(runner, "utf8");
  assert.ok(!src.includes('"workspace"'), "no unused base tag");
  assert.ok(!/tmpBase/.test(src), "no unused tmpBase result field");
});

// ---- v0.7.7 round 10 (review; owner ruling 2026-11-02: "these all need to
// be fixed and tested properly"). Written first and seen failing on the
// round-9 runner. Every test uses its own isolated base and kills what it starts.

test("(r10-1) a test that passes but leaves a process running in the tests' group: the runner stops it, then removes its folder, names the leak and exits non-zero", {
  timeout: 120000,
  skip: process.platform === "win32" ? "POSIX process groups" : false,
}, async () => {
  const base = path.join(shortDir("lk"), "b");
  const dir = shortDir("fx");
  const pidFile = path.join(dir, "sleeper.pid");
  const fixture = path.join(dir, "leak.test.ts");
  // Not detached: the sleeper stays in the tests' process group, as any
  // process a test starts and forgets does.
  fs.writeFileSync(fixture, `import { test } from "node:test";\nimport { spawn } from "node:child_process";\nimport * as fs from "node:fs";\ntest("leaks a process", () => {\n  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\n  c.unref();\n  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));\n});\n`);
  let sleeper = 0;
  try {
    const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv({ AGENT_BRIDGE_TEST_TMP: base }) });
    sleeper = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(sleeper > 0, "the fixture started its sleeper");
    assert.notEqual(r.status, 0, `a leaked process fails the run (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /left processes behind/, `one line names the leak: ${r.stderr}`);
    const deadline = Date.now() + 3000;
    while (alive(sleeper) && Date.now() < deadline) await sleep(100);
    assert.equal(alive(sleeper), false, "the leaked process was stopped before the cleanup");
    assert.ok(!fs.existsSync(base), `the run's folder, lock and base are gone (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
  } finally {
    if (sleeper) { try { process.kill(sleeper, "SIGKILL"); } catch { /* gone */ } }
  }
});

test("(r10-2) once the tests' group is seen gone, the escalation (timer or second signal) sends no signal to it: its id may be reused", {
  timeout: 90000,
  skip: process.platform === "win32" ? "POSIX process groups" : false,
}, async () => {
  const base = path.join(shortDir("es"), "b");
  const fxDir = shortDir("fx");
  const { pidFile, fixture } = hangingFixture(fxDir);
  const sent: string[] = [];
  let pretendGone = false;
  const realKill = process.kill;
  // The spy: records every non-zero signal to a group; swallows the first
  // SIGTERM (so the tree keeps running and no 'close' cleans up), and once
  // pretendGone is set answers the runner's liveness probe (signal 0) with
  // ESRCH, as a group that has exited does.
  (process as any).kill = (pid: number, sig?: string | number) => {
    if (pid < 0 && sig === 0 && pretendGone) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    if (pid < 0 && sig !== 0) {
      sent.push(String(sig));
      if (sig === "SIGTERM") return true;
    }
    return realKill.call(process, pid, sig as any);
  };
  const saved = process.env.AGENT_BRIDGE_TEST_TMP;
  process.env.AGENT_BRIDGE_TEST_TMP = base; // its own free base: a top-level run that takes the lock
  let done: Promise<{ status: number | null }> | null = null;
  let leaf = 0;
  let pgid = 0;
  try {
    done = mod.runTestFilesWithSignals([fixture], { timeoutMs: 60000, log: path.join(fxDir, "run.log") });
    if (saved === undefined) delete process.env.AGENT_BRIDGE_TEST_TMP; else process.env.AGENT_BRIDGE_TEST_TMP = saved;
    assert.ok(await waitForFile(pidFile), "the hanging fixture started");
    leaf = Number(fs.readFileSync(pidFile, "utf8"));
    const [own] = runFolders(base);
    pgid = Number(fs.readFileSync(path.join(base, own, mod.OWNER_NAME), "utf8").split("\n")[2]);
    process.emit("SIGTERM" as any, "SIGTERM" as any); // the runner's own listener, as a real SIGTERM calls it
    pretendGone = true;
    await sleep(5600); // past the 5 s escalation
    process.emit("SIGTERM" as any, "SIGTERM" as any); // a second signal
    await sleep(200);
    assert.deepEqual(sent, ["SIGTERM"], `only the first stop signal was sent; nothing after the group was seen gone: ${JSON.stringify(sent)}`);
  } finally {
    if (saved === undefined) delete process.env.AGENT_BRIDGE_TEST_TMP; else process.env.AGENT_BRIDGE_TEST_TMP = saved;
    (process as any).kill = realKill;
    if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
    if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* gone */ } }
  }
  const result = await Promise.race([done, sleep(20000).then(() => null)]);
  assert.ok(result, "the run ended once its tests were gone");
  assert.equal(result.status, 143, "exits 128 + SIGTERM");
  assert.ok(!fs.existsSync(base), "its folder, lock and base are gone");
});

test("(r10-4) a base the runner creates — in perRunTmpDir or acquireRunLock, after another run removed it — carries the marker; an existing folder it did not create stays unmarked", () => {
  const viaRunDir = path.join(shortDir("m"), "b");
  const { dir } = mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: viaRunDir } });
  assert.ok(dir.startsWith(viaRunDir + path.sep));
  assert.ok(fs.existsSync(path.join(viaRunDir, BASE_MARKER)), "perRunTmpDir marked the base it created");
  const viaLock = path.join(shortDir("m"), "b");
  const got = mod.acquireRunLock(viaLock);
  try {
    assert.ok(got.release, `locked: ${got.refusal}`);
    assert.ok(fs.existsSync(path.join(viaLock, BASE_MARKER)), "acquireRunLock marked the base it created");
  } finally {
    got.release?.();
  }
  const existing = shortDir("m");
  mod.perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: existing } });
  const lock = mod.acquireRunLock(existing);
  lock.release?.();
  assert.ok(!fs.existsSync(path.join(existing, BASE_MARKER)), "a folder the runner did not create is never marked");
});

for (const depth of [0, 1]) {
  test(`(r10-5) the AGENT_BRIDGE_TEST_CRASH hook is ${depth ? "honoured in a runner started from a test (depth 1)" : "ignored in a runner not started from a test (depth 0)"}`, {
    timeout: 120000,
    skip: process.platform === "win32" ? "POSIX process groups" : false,
  }, () => {
    const base = path.join(shortDir("hk"), "b");
    const dir = shortDir("fx");
    const { marker, fixture } = markerFixture(dir);
    const trigger = path.join(dir, "now");
    fs.writeFileSync(trigger, "");
    const extra: Record<string, string> = { AGENT_BRIDGE_TEST_TMP: base, AGENT_BRIDGE_TEST_CRASH: `exit:${trigger}` };
    if (depth) extra.AGENT_BRIDGE_TEST_DEPTH = String(depth);
    const r = spawnSync(process.execPath, [runner, fixture], { cwd: root, encoding: "utf8", timeout: 110000, env: cleanEnv(extra) });
    if (depth) {
      assert.equal(r.status, 3, `the hook fired (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /test hook/);
    } else {
      assert.equal(r.status, 0, `the hook is inert (got ${r.status}); out:\n${r.stdout}\n${r.stderr}`);
      assert.doesNotMatch(r.stderr, /test hook/);
      assert.ok(fs.existsSync(marker), "the fixture ran");
      assert.match(r.stdout, /temp check: 0 left behind/);
    }
    assert.ok(!fs.existsSync(base), `the base is gone either way (left: ${fs.existsSync(base) ? fs.readdirSync(base).join(", ") : ""})`);
  });
}

// Final review of 22deb64: on win32 (no process groups) the test tree counts
// as gone once its root has exited — a later taskkill /T on that pid could hit
// an unrelated tree that reused it — even while 'close' is still pending.
test("(final) testTreeGone: win32 counts an exited root as gone before 'close'; POSIX asks the group", () => {
  assert.equal(typeof mod.testTreeGone, "function", "the runner exports testTreeGone");
  const alive = () => true;
  const dead = () => false;
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: null, signalCode: null }, { platform: "win32", closed: false, groupAlive: alive }), false, "win32, running");
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: 0, signalCode: null }, { platform: "win32", closed: false, groupAlive: alive }), true, "win32, exited but not closed");
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: null, signalCode: "SIGTERM" }, { platform: "win32", closed: false, groupAlive: alive }), true, "win32, killed but not closed");
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: null, signalCode: null }, { platform: "win32", closed: true, groupAlive: alive }), true, "win32, closed");
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: 0, signalCode: null }, { platform: "darwin", closed: true, groupAlive: alive }), false, "POSIX: an exited leader with a live group is not gone");
  assert.equal(mod.testTreeGone({ pid: 42, exitCode: null, signalCode: null }, { platform: "darwin", closed: false, groupAlive: dead }), true, "POSIX: an empty group is gone");
  assert.equal(mod.testTreeGone({ pid: undefined }, { platform: "darwin", closed: false, groupAlive: alive }), true, "never spawned");
});
