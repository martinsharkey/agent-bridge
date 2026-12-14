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
// #113 (owner ruling, 2026-11-01: "have them clean up their own from now on as
// a rule"): every run keeps its scratch in its own per-run folder and removes it
// when the run ends — pass or fail — then verifies (owner ruling, 2026-11-01:
// "The testing should have a step that ensures temp files are removed once
// everything passes") and prints "temp check: N left behind" (N > 0 fails).
// v0.7.7 (owner rulings 2026-11-01: scratch stays INSIDE the workspace, never
// the system temp folder): the per-run base is <repo root>/tmp/abt (tmp/ is
// git-ignored) or AGENT_BRIDGE_TEST_TMP; the per-run folder is <base>/<n>, and
// every child gets it as TMPDIR/TMP/TEMP. A folder too long for tsx's IPC pipe
// FAILS the run before anything starts — there is no fallback. A run OWNS its
// folder (an owner file inside names the runner's pid, its start time and, on
// POSIX, its tests' process group) and deletes only that folder. A leftover
// from a killed run is deleted by a later run only once it is measured not in
// use (sweepLeftovers). A top-level run holds
// <base>/run.lock as an anti-runaway guard (the env depth guard is primary),
// so a second top-level run on the same base refuses even when its env was
// rebuilt (2026-11-02: ~70 concurrent suites). The leftover check judges only
// this run's per-run folder and base; new scratch in the OS temp folder is a
// warning line, never a failure.
import * as fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as os from "node:os";
// v0.7.7 round 8: the one process-tree kill, shared with the updater.
import { killTree } from "../extension/kill-tree.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// #113 round 4: the REAL OS temp root, captured at module load — BEFORE any
// run overrides TMPDIR for its children (under an outer runner a child's
// os.tmpdir() is the outer run's per-run folder). v0.7.7: used ONLY for the
// warning scan below; no scratch is ever made there. A parent runner passes it
// to every child as AGENT_BRIDGE_REAL_TMPDIR.
const REAL_OS_TMP_ROOT = (() => {
  const saved = process.env.TMPDIR;
  delete process.env.TMPDIR;
  try {
    return os.tmpdir();
  } finally {
    if (saved !== undefined) process.env.TMPDIR = saved;
  }
})();

/** #113 round 4: the real OS temp root for this process — the env var a parent runner passed, else the one captured at load. */
const realTmpRoot = (env = process.env) =>
  (env.AGENT_BRIDGE_REAL_TMPDIR && env.AGENT_BRIDGE_REAL_TMPDIR.trim()) || REAL_OS_TMP_ROOT;

// #113 follow-up: the scratch-name prefixes the OS-temp warning scan names.
// ab-* / ab<digit>* / agent-bridge-* are the prefixes tests' mkdtemp calls use
// (see the #113 sweep); abt-* is the pre-v0.7.7 per-run fallback.
const SCRATCH_PREFIXES = ["ab-", "agent-bridge-", "abt-"];
const isScratch = (name) => SCRATCH_PREFIXES.some((p) => name.startsWith(p)) || /^ab\d/.test(name);

/** v0.7.7: the lock file a live top-level run holds in its base (contents: its pid, then its start time). */
export const LOCK_NAME = "run.lock";

/** v0.7.7 round 8: the owner file inside every per-run folder (contents: the runner's pid, then its start time in ms). */
export const OWNER_NAME = ".agent-bridge-run";

/**
 * v0.7.7: the per-run base — AGENT_BRIDGE_TEST_TMP (resolved against the repo
 * root when relative), else <repo root>/tmp/abt. tmp/ is git-ignored
 * (.gitignore), so the scratch is inside the workspace and never committed;
 * never <repo parent> (a standalone clone's parent may be the home folder).
 */
export function testTmpBase({ root = packageRoot, env = process.env } = {}) {
  const asked = env.AGENT_BRIDGE_TEST_TMP && env.AGENT_BRIDGE_TEST_TMP.trim();
  return asked ? path.resolve(root, asked) : path.join(root, "tmp", "abt");
}

/**
 * v0.7.7: the longest tsx IPC pipe path a child can create inside `dir`, and
 * the platform's limit. How tsx 4.23.15 (the copy `npx tsx` resolves here)
 * builds the path, read in its dist:
 *   - dist/temporary-directory-Du7LpLp9.mjs:1 —
 *     q=m.join(n.tmpdir(),`tsx-${j}`) with j = process.geteuid() (else the
 *     user name): <os.tmpdir()>/tsx-<euid>;
 *   - dist/index-Bqjv9TxC.mjs:1 — getPipePath(e) = path.join(<that dir>,
 *     `${e}.pipe`), on Windows prefixed \\?\pipe\ (a named pipe, no socket
 *     path limit);
 *   - dist/cli.mjs:1 — the server binds getPipePath(process.pid) after
 *     mkdir(<tsx dir>), and the child's client (dist/client-XItNFmsq.cjs:1)
 *     joins the same os.tmpdir() — so TMPDIR decides the path.
 * The pid is the CHILD's, unknown in advance: 7 digits covers any pid.
 * The limit, Node docs (https://nodejs.org/api/net.html, "Identifying paths
 * for IPC connections", read 2026-11-02): a pathname longer than
 * sizeof(sockaddr_un.sun_path) throws; "Typical values are 107 bytes on Linux
 * and 103 bytes on macOS."
 */
export function tsxPipeBudget(dir, { platform = process.platform, euid = typeof process.geteuid === "function" ? process.geteuid() : 0 } = {}) {
  // v0.7.7 round 6: the limit is in BYTES (sun_path is a byte array), so a
  // non-ASCII folder is measured as UTF-8 bytes, not JavaScript characters.
  const length = Buffer.byteLength(path.join(dir, `tsx-${euid}`, `${"9".repeat(7)}.pipe`));
  const limit = platform === "win32" ? Infinity : platform === "darwin" ? 103 : 107;
  return { length, limit, ok: length <= limit };
}

function tooLongMessage(dir, budget) {
  return `agent-bridge run-tests: refusing to start: the per-run folder ${dir} is too long for tsx's IPC pipe (${budget.length} of ${budget.limit} bytes); set AGENT_BRIDGE_TEST_TMP to a shorter folder inside the workspace (git-ignored, e.g. <workspace>/tmp/abt)`;
}

/**
 * v0.7.7: the refusal line when the FIRST per-run folder this base would get
 * is too long for tsx's pipe, else null. Pure (creates nothing), so the CLI
 * entry point can refuse before --log makes any folder.
 */
export function tooLongRefusal({ root = packageRoot, env = process.env } = {}) {
  const dir = path.join(testTmpBase({ root, env }), "1");
  const budget = tsxPipeBudget(dir);
  return budget.ok ? null : tooLongMessage(dir, budget);
}

/**
 * #113 / v0.7.7: the per-run scratch folder every child process sees as its
 * temp folder: <base>/<n>, the first free n claimed with an exclusive mkdir
 * (fs.mkdirSync without `recursive` fails with EEXIST when the folder exists),
 * so a run and the in-process runs its tests start never share one, and the
 * name stays SHORT for tsx's pipe. If the folder would be too long for that
 * pipe, it THROWS with the one-line refusal before creating anything — there
 * is no fallback to the system temp folder (owner ruling, 2026-11-01).
 * The folder is this run's alone — OWNER_NAME inside it records the runner's
 * pid and start time (the CLI run adds its tests' process group once they are
 * spawned), so another run can tell a folder in use from a leftover
 * (sweepLeftovers) and never deletes the former.
 */
export function perRunTmpDir({ root = packageRoot, env = process.env, pid = process.pid } = {}) {
  const base = testTmpBase({ root, env });
  for (let n = 1; ; n++) {
    const dir = path.join(base, String(n));
    const budget = tsxPipeBudget(dir);
    if (!budget.ok) throw new Error(tooLongMessage(dir, budget));
    makeBase(base);
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      if (e.code === "ENOENT") { n--; continue; } // the base was removed meanwhile by a run that just finished: make it again
      throw e;
    }
    fs.writeFileSync(path.join(dir, OWNER_NAME), `${pid}\n${Date.now()}\n`);
    process.stderr.write(`per-run tmp: ${dir}\n`);
    return { dir };
  }
}

/**
 * v0.7.7 round 7: the marker file the runner writes into a base it creates
 * itself. Round 8: only a base carrying it is ever scanned for leftovers
 * (sweepLeftovers): a folder someone else made — AGENT_BRIDGE_TEST_TMP can
 * name any folder — never loses an entry to the runner.
 */
export const BASE_MARKER = ".agent-bridge-test-base";

/**
 * v0.7.7 round 10: the ONE place the runner creates a base — prepareRun,
 * acquireRunLock and perRunTmpDir all call it, so a base re-created after
 * another run removed it (removeBaseIfEmpty) is marked again. The exclusive
 * mkdir (no `recursive`: EEXIST when the folder exists) decides who created
 * it; only the creator writes the marker, right after the mkdir. A folder
 * that already exists — AGENT_BRIDGE_TEST_TMP may name any — is never marked.
 * Throws any error but EEXIST.
 */
function makeBase(base) {
  fs.mkdirSync(path.dirname(base), { recursive: true });
  try {
    fs.mkdirSync(base);
  } catch (e) {
    if (e.code === "EEXIST") return;
    throw e;
  }
  fs.writeFileSync(path.join(base, BASE_MARKER), "");
}

/**
 * v0.7.7: how long an empty or unparseable run.lock, or a numeric folder with
 * no owner file, counts as another run's (a run between creating the file or
 * folder and writing its contents).
 */
const CREATING_MS = 60 * 1000;

/**
 * Whether a pid is running. Node docs (https://nodejs.org/api/process.html,
 * process.kill, read 2026-11-02): "0 can be sent to test for the existence of
 * a process, it has no effect if the process exists, but will throw an error
 * if the process does not exist" (ESRCH). EPERM means it exists but is not
 * ours: alive. A reused pid looks alive — fail safe: nothing is deleted.
 */
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

/**
 * v0.7.7 round 9: whether any process of POSIX process group `pgid` is
 * running. The same Node docs (process.kill): "pid can be a negative number
 * to signal a process group" (kill(2)); signal 0 tests, ESRCH means the group
 * is empty, EPERM means it exists but is not ours (alive: fail safe).
 */
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

/**
 * Whether a run's test tree is gone, so it must not be signalled again (its
 * pid or group id may since have been reused). POSIX: the tests' process
 * group is empty. win32 has no groups: the root has exited, or 'close' fired
 * — 'close' can lag 'exit' while a grandchild holds the pipe, and a tree
 * kill (killTree) on the exited root's pid could end an unrelated tree.
 */
export function testTreeGone(child, { platform = process.platform, closed = false, groupAlive: alive = groupAlive } = {}) {
  if (child.pid === undefined) return true;
  if (platform !== "win32") return !alive(child.pid);
  return closed || child.exitCode != null || child.signalCode != null;
}

/** The pid on the first line of a lock or owner file, or NaN when empty or unparseable. */
function firstLinePid(raw) {
  const first = String(raw).split("\n")[0].trim();
  return /^\d+$/.test(first) && Number(first) > 0 ? Number(first) : NaN;
}

/**
 * v0.7.7 rounds 7-8: <base>/run.lock's state — null when there is none, else
 * { pid (NaN when empty or unparseable), live }. Live: the pid is running,
 * or (no pid) the file is under a minute old — a run between creating and
 * filling it. No host or age rule for a pid (round 6's took over live runs).
 */
function readLock(lock) {
  let raw;
  let mtimeMs;
  try {
    raw = fs.readFileSync(lock, "utf8");
    mtimeMs = fs.statSync(lock).mtimeMs;
  } catch { return null; }
  const pid = firstLinePid(raw);
  return { pid, live: pid > 0 ? pidAlive(pid) : Date.now() - mtimeMs < CREATING_MS };
}

/**
 * v0.7.7 round 8: take <base>/run.lock for a top-level run — an anti-runaway
 * guard only; the env depth guard (testDepth) is primary. Independent of env
 * vars, so a runner started with a rebuilt env on the same base still
 * refuses. fs.openSync(lock, "wx") creates the file or fails with EEXIST
 * (Node docs, File system flags: "'wx': Like 'w' but fails if the path
 * exists"); the pid and start time are then written into it. A lock whose
 * pid is alive refuses. A lock whose pid is dead, or an empty/unparseable
 * one over a minute old, is unlinked and the "wx" create retried ONCE; if
 * that fails too, the run refuses.
 * Two runs replacing one stale lock at the same moment can both start (the
 * second unlinks the first's fresh lock). Since round 8 that rare double run
 * is harmless: no run deletes another run's folder, and release() removes
 * the lock only while it still holds this run's own content.
 * Returns { release } or { refusal }.
 */
export function acquireRunLock(base, { pid = process.pid } = {}) {
  const lock = path.join(base, LOCK_NAME);
  const refuse = (why) => ({ refusal: `agent-bridge run-tests: refusing to start: ${why}; one top-level run per base — wait for it, or set AGENT_BRIDGE_TEST_TMP to another folder inside the workspace (if no test run is alive, the pid was reused by another process: remove ${lock} yourself)\n` });
  const mine = `${pid}\n${Date.now()}\n`;
  const create = () => {
    makeBase(base);
    const fd = fs.openSync(lock, "wx");
    try { fs.writeSync(fd, mine); } finally { fs.closeSync(fd); }
  };
  try {
    create();
  } catch (e) {
    if (e.code !== "EEXIST") return refuse(`cannot create ${lock}: ${e.message}`);
    const held = readLock(lock);
    if (held?.live) return refuse(held.pid > 0 ? `another test run (pid ${held.pid}) holds ${lock}` : `${lock} is being written by another run`);
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
    try { create(); } catch { return refuse(`could not take ${lock}`); }
  }
  const release = () => {
    try { if (fs.readFileSync(lock, "utf8") === mine) fs.unlinkSync(lock); } catch { /* already gone */ }
  };
  return { release };
}

/** v0.7.7: the live pid holding <base>/run.lock, or null (no lock, unparseable, or dead). */
export function liveLockHolder(base) {
  const held = readLock(path.join(base, LOCK_NAME));
  return held?.live && held.pid > 0 ? held.pid : null;
}

/** v0.7.7: a per-run folder's owner file as { pid, started, pgid } (NaN when missing or unparseable), or null when unreadable. */
function readOwner(dir) {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, OWNER_NAME), "utf8"); } catch { return null; }
  const lines = raw.split("\n");
  return { pid: firstLinePid(raw), started: Number(lines[1]), pgid: firstLinePid(lines[2] ?? "") };
}

/**
 * v0.7.7: the age past which a leftover whose use cannot be measured is
 * deleted, and past which a folder measured IN use gets a pid-reuse warning.
 * The age counts from the NEWER of the owner file's start time and the
 * folder's mtime.
 */
export const LEFTOVER_DELETE_MS = 24 * 3600 * 1000;

/**
 * v0.7.7 rounds 8-9: at the start of a top-level run, judge every per-run
 * folder (all-digit name, a real directory, never a symlink) in a MARKED base
 * that is not this run's. Liveness is MEASURED, not inferred:
 *   - in use: its runner pid is alive, or (POSIX) its tests' process group,
 *     recorded in the owner file, still has a process (groupAlive). A killed
 *     runner's tests run on in their own group, and a hanging test outlives
 *     the per-test timeout, so no age proves them gone. Kept; named only when
 *     over LEFTOVER_DELETE_MS old, as a possibly reused pid, with how to
 *     remove it by hand. Never deleted automatically.
 *   - measured not in use (POSIX, group recorded, pid and group both gone):
 *     deleted at once, whatever its age.
 *   - unmeasurable (win32 has no process groups, so a dead runner's orphaned
 *     tests cannot be detected; or no group was recorded: a run killed before
 *     spawning, a runTestFiles run, or no owner file): kept with a warning
 *     until it is over LEFTOVER_DELETE_MS old, then deleted. A numeric folder
 *     with no owner file under CREATING_MS old is a run mid-creation: skipped.
 * Two runs deleting one folder at once is harmless: restoreWriteAndRemove
 * ends in fs.rmSync with `force: true`, which ignores a path already gone.
 * The lines never fail the run. Returns { kept, deleted }.
 * Round 10, a known limit: only processes in the tests' group are measured.
 * A process a test starts in a group or session of its own (`detached: true`,
 * setsid) is invisible to groupAlive, so once the runner and the group are
 * gone its folder is judged not in use and deleted under it. Tests must not
 * detach their own children (README, Test).
 */
export function sweepLeftovers(base, { now = Date.now(), platform = process.platform } = {}) {
  const kept = [];
  const deleted = [];
  if (!fs.existsSync(path.join(base, BASE_MARKER))) return { kept, deleted };
  for (const name of listDir(base)) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(base, name);
    let st;
    try { st = fs.lstatSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    const owner = readOwner(dir);
    const { pid, started, pgid } = owner ?? { pid: NaN, started: NaN, pgid: NaN };
    const age = now - Math.max(st.mtimeMs, Number.isFinite(started) ? started : 0);
    if (!(pid > 0) && age < CREATING_MS) continue;
    const measurable = platform !== "win32" && pgid > 0;
    const hours = `${(Math.max(age, 0) / 3600000).toFixed(1)} h old`;
    if ((pid > 0 && pidAlive(pid)) || (measurable && groupAlive(pgid))) {
      if (age > LEFTOVER_DELETE_MS) {
        kept.push(dir);
        process.stderr.write(`WARNING: test-run folder ${dir} (${hours}) still looks in use (pid ${pid}${measurable ? ` or process group ${pgid}` : ""} is running), but the pid may have been reused by another process: kept; if no test run is active, delete the folder by hand\n`);
      }
      continue;
    }
    const what = `WARNING: leftover test-run folder ${dir} (${hours}; ${pid > 0 ? `its run, pid ${pid}, is not running` : "no readable owner file"})`;
    if (measurable || age > LEFTOVER_DELETE_MS) {
      restoreWriteAndRemove(dir);
      deleted.push(dir);
      process.stderr.write(`${what}: deleted (${measurable ? "its tests' process group is gone" : "over 24 h old"})\n`);
    } else {
      kept.push(dir);
      process.stderr.write(`${what}: kept until it is 24 h old (${platform === "win32" ? "Windows" : "no process group recorded"}: whether its tests still run cannot be measured)\n`);
    }
  }
  return { kept, deleted };
}

/** v0.7.7: a folder's entry names, minus the lock file and (round 7) the base marker; [] when it does not exist. */
const listDir = (dir) => {
  try { return fs.readdirSync(dir).filter((n) => n !== LOCK_NAME && n !== BASE_MARKER); } catch { return []; }
};

/**
 * #113 follow-up (owner ruling, 2026-11-01): snapshot the agent-bridge scratch
 * entries in a folder (names only). v0.7.7: used only for the OS temp
 * folder's warning scan; the base is judged by every new entry.
 */
export function snapshotScratch(dir) {
  try { return new Set(fs.readdirSync(dir).filter(isScratch)); } catch { return new Set(); }
}

/**
 * #113 round 3: remove a folder, restoring write permission first. A test can
 * leave a subfolder read-only (fs.chmodSync(dir, 0o444), as the journal
 * fixtures do); on POSIX fs.rmSync then fails with EPERM and the whole scratch
 * tree survives the run. Hand-rolled walk, justified per the owner rules §3:
 * what was checked — Node's fs (corpora/vendor/nodejs/fs.md) has no recursive
 * chmod (chmodSync takes exactly one path), and rmSync's own retry loop
 * (maxRetries/retryDelay, EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM) re-attempts the
 * SAME failing call — for EPERM from a read-only directory the retry cannot
 * help, because only restoring the mode does. Why the vendor falls short: no
 * single API restores modes while deleting. The extension of the vendor's own
 * code: chmod each entry mode|0o200 (u+w) top-down, then rmSync with its own
 * retries. Best effort by design — cleanup must never mask a test failure.
 * #142 round 4 (review, LOW): symlinks are SKIPPED. statSync/chmodSync follow
 * a link, so a link inside the folder to a read-only file outside it had that
 * outside file made writable. lstatSync reports the link itself; a link needs
 * no chmod to be removed (rmSync unlinks it and never touches its target).
 */
export function restoreWriteAndRemove(dir) {
  if (!dir) return;
  const makeWritable = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    fs.chmodSync(p, st.mode | 0o200);
  };
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); // Dirent.isDirectory() is false for a symlink: never walked through
      try { makeWritable(p); } catch { /* not ours, or already gone */ }
    }
  };
  try { walk(dir); } catch { /* never throw from cleanup */ }
  try { makeWritable(dir); } catch { /* already gone */ }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* held open by an OS handle */ }
}

/**
 * #142 round 4 (review, MEDIUM): how deep in a runner tree this process sits —
 * AGENT_BRIDGE_TEST_DEPTH, 0 at the top (unset), +1 per runner level (every
 * runTestFiles child gets this value + 1). A runner at depth MAX_TEST_DEPTH or
 * more refuses to start, even with the nested opt-in.
 */
export const MAX_TEST_DEPTH = 2;
export function testDepth(env = process.env) {
  const v = Number.parseInt(env.AGENT_BRIDGE_TEST_DEPTH ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function depthRefusal(depth) {
  return `agent-bridge run-tests: refusing to start: AGENT_BRIDGE_TEST_DEPTH is ${depth} (a runner ${MAX_TEST_DEPTH} or more levels down a runner tree never starts, even with AGENT_BRIDGE_NESTED_RUNNER=1, #142)\n`;
}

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
  fs.mkdirSync(path.dirname(abs), { recursive: true });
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
// #113 follow-up (owner ruling) / v0.7.7: after the per-run folder is removed, a
// verification step judges what THIS run could have created — its per-run
// folder and (top-level only) every new entry in its locked base. Any leftover
// FAILS the run with a non-zero exit even when every test passed, and one
// result line is printed either way ("temp check: 0 left behind" / "temp
// check: N left behind: ..."). New scratch-named entries in the OS temp folder
// get a "temp warning:" line only: other processes share that folder.
export function runTestFiles(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), stdio = "inherit", log = null, nested = null } = {}) {
  const run = prepareRun(files, { timeoutMs, cwd, nested });
  if (run.refusedResult) return run.refusedResult;
  let r = null;
  let output = null;
  let result;
  try {
    if (log) {
      r = spawnSync(run.command, run.args, { ...run.opts, stdio: ["inherit", "pipe", "pipe"], encoding: "buffer" });
      output = `${r.stdout?.toString() ?? ""}${r.stderr?.toString() ?? ""}`;
    } else {
      r = spawnSync(run.command, run.args, { ...run.opts, stdio });
    }
  } finally {
    // Pass or fail (#113): the run's scratch folder never outlives the run.
    result = finishRun(run, { status: r?.status ?? null, output, log });
  }
  return result;
}

/** v0.7.7 round 8: how long after the first signal the test tree gets SIGKILL (a second signal does it at once). */
const KILL_AFTER_MS = 5000;
/** v0.7.7 round 8: after the escalation, how long the runner waits for the tree's process group to empty before cleaning up anyway. */
const GROUP_GONE_GRACE_MS = 2000;
/** v0.7.7 round 10: after a normal 'close', how long the tests' group may take to empty (its last exits being reaped) before a process left in it counts as leaked. */
const LEAK_GRACE_MS = 3000;

/**
 * v0.7.7 rounds 6-8: the CLI entry point's run. The same prepare/finish as
 * runTestFiles, but the child is spawned asynchronously so this process can
 * act on a signal: spawnSync blocks the event loop, and Node runs a signal
 * listener only on the event loop. Node docs
 * (https://nodejs.org/api/process.html, Signal events, read 2026-11-02):
 * "'SIGTERM' and 'SIGINT' have default handlers on non-Windows platforms that
 * reset the terminal mode before exiting with code 128 + signal number. If one
 * of these signals has a listener installed, its default behavior will be
 * removed (Node.js will no longer exit)."
 * Round 8: on POSIX the child leads its OWN process group — `detached`
 * (corpora/vendor/nodejs/child_process.md: "On non-Windows platforms, if
 * options.detached is set to true, the child process will be made the leader
 * of a new process group and session") — so the shared killTree
 * (extension/kill-tree.js) reaches every process of the test tree with one
 * group signal. Forwarding to the child alone was not enough: on SIGTERM,
 * npm, tsx and node's test runner exit at once and a test file that ignores
 * SIGTERM lives on as an orphan (seen 2026-11-02). The cost: a signal sent to
 * the RUNNER's group (a terminal's Ctrl-C) reaches only the runner, which
 * forwards it; a SIGKILL to the runner cannot be caught, so its tree runs on
 * (a hanging test outlives the per-test timeout) and leaves its folder. Round
 * 9: the tests' group id is written into the owner file once spawned, so a
 * later run measures whether that tree still runs (sweepLeftovers) and
 * deletes the folder only once it is gone.
 * Round 9: a runner that dies WITHOUT a handled signal no longer orphans its
 * tests. An uncaught exception or unhandled rejection after the spawn (say
 * EPIPE on stdout in finishRun) is routed to one emergency cleanup: SIGKILL
 * the tests' group, remove this run's folder, release the lock, exit 1. A
 * synchronous process 'exit' hook runs the same cleanup when anything calls
 * process.exit before the normal cleanup ran (Node docs, process 'exit'
 * event: "Listener functions must only perform synchronous operations" —
 * killTree, restoreWriteAndRemove and the lock release all are).
 * On SIGINT/SIGTERM/SIGHUP/SIGALRM/SIGQUIT/SIGUSR1/SIGUSR2 (those the
 * platform has) the runner sends the tree SIGINT (for
 * SIGINT) or SIGTERM (Windows: killTree's forced tree kill); a second signal, or
 * KILL_AFTER_MS after the first, sends SIGKILL. After the child's 'close' it
 * waits until testTreeGone() — POSIX: the tree's group is empty
 * (process.kill(-pid, 0) throws ESRCH); win32 (no groups): the root has exited —
 * THEN removes the run folder, releases the lock and exits 128 + the signal
 * number. If a process outlives the SIGKILL grace (GROUP_GONE_GRACE_MS), the
 * cleanup runs anyway — acceptable ONLY because the folder belongs to this
 * run alone (round 8): nothing another run uses is deleted. An 'error'
 * cleans up only when the child never started (no pid); a failed kill also
 * emits 'error' (child_process.md:1511, "The process could not be killed")
 * while the child lives, so it waits for 'close'.
 * Round 10: every 'close' checks the tests' group too. A process a test left
 * running in it is stopped by the same path (SIGTERM, SIGKILL after
 * KILL_AFTER_MS, wait for the group) BEFORE the folder is removed, one line
 * names the leak, and the run exits non-zero. No group signal is sent once
 * the group is seen gone.
 */
export function runTestFilesWithSignals(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), log = null } = {}) {
  const run = prepareRun(files, { timeoutMs, cwd, nested: null });
  if (run.refusedResult) return Promise.resolve(run.refusedResult);
  return new Promise((resolve) => {
    const posix = process.platform !== "win32";
    const child = spawn(run.command, run.args, { ...run.opts, detached: posix, stdio: log ? ["inherit", "pipe", "pipe"] : "inherit" });
    const chunks = [];
    if (log) {
      child.stdout.on("data", (d) => chunks.push(d));
      child.stderr.on("data", (d) => chunks.push(d));
    }
    // Round 9: the tests' process group (POSIX: the detached child leads it)
    // goes into the owner file, so a later run can measure it (sweepLeftovers).
    if (posix && child.pid !== undefined) {
      try { fs.appendFileSync(path.join(run.tmp.dir, OWNER_NAME), `${child.pid}\n`); } catch { /* the folder is checked at the end anyway */ }
    }
    let caught = null;
    let killedAt = null;
    let escalation = null;
    let leaked = false;
    let closed = false;
    let cleaned = false;
    const groupGone = () => testTreeGone(child, { closed });
    // Round 10: every group signal is sent only after checking the group
    // still exists — a group that is gone may have had its id reused by an
    // unrelated group — and a group seen gone also clears the escalation.
    const hardKill = () => {
      if (groupGone()) { clearTimeout(escalation); return; }
      if (killedAt === null) killedAt = Date.now();
      killTree(child, { signal: "SIGKILL", groupChecked: true });
    };
    // The one stop path (a caught signal, or round 10's leftover processes
    // after 'close'): `signal` to the group, SIGKILL KILL_AFTER_MS later.
    const stop = (signal) => {
      if (!groupGone()) killTree(child, { signal, groupChecked: true });
      clearTimeout(escalation);
      escalation = setTimeout(hardKill, KILL_AFTER_MS);
    };
    const onSignal = (sig) => {
      if (caught || escalation) { caught ??= sig; hardKill(); return; }
      caught = sig;
      process.stderr.write(`agent-bridge run-tests: ${sig} received: stopping the test run and removing its scratch (a second signal kills it at once)\n`);
      // npm forwards only SIGINT and SIGTERM to its own child (npm 11.19.0,
      // @npmcli/run-script lib/signal-manager.js: forwardedSignals =
      // ['SIGINT', 'SIGTERM']); the group signal reaches every process anyway,
      // and SIGTERM is the plain "stop" every one of them handles.
      stop(sig === "SIGINT" ? "SIGINT" : "SIGTERM");
    };
    // SIGALRM too: a time cap such as `perl -e 'alarm N; exec ...'` stops the run with it.
    // Round 9: SIGUSR1/SIGUSR2 — unhandled, SIGUSR2 killed the runner outright
    // and SIGUSR1 started Node's inspector while the tests ran on.
    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM", "SIGQUIT", "SIGUSR1", "SIGUSR2"].filter((s) => s in os.constants.signals);
    for (const sig of signals) process.on(sig, onSignal);
    // Round 9: the emergency cleanup — synchronous, idempotent. A group that
    // is gone is not signalled (its id may be reused).
    const emergency = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(escalation);
      if (!groupGone()) killTree(child, { signal: "SIGKILL", groupChecked: true });
      // Synchronous here (this runs from the 'exit' hook): give the killed
      // group up to GROUP_GONE_GRACE_MS to empty before its folder goes.
      const until = Date.now() + GROUP_GONE_GRACE_MS;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!groupGone() && Date.now() < until) Atomics.wait(pause, 0, 0, 20);
      restoreWriteAndRemove(run.tmp.dir);
      if (!run.isNested) {
        run.lock.release();
        removeBase(run);
      }
    };
    const say = (line) => { try { fs.writeSync(2, line); } catch { /* stderr gone too */ } };
    const onExit = () => {
      if (cleaned) return;
      say("agent-bridge run-tests: exiting before its cleanup: killing the test run and removing its scratch\n");
      emergency();
    };
    const onCrash = (e) => {
      say(`agent-bridge run-tests: ${e?.stack ?? e}\nagent-bridge run-tests: crashed: killing the test run and removing its scratch\n`);
      emergency();
      process.exit(1);
    };
    process.on("exit", onExit);
    process.on("uncaughtException", onCrash);
    process.on("unhandledRejection", onCrash);
    // Test-only hook, inert unless the env var is set (the suite's proof of
    // the cleanup above): AGENT_BRIDGE_TEST_CRASH=<throw|reject|exit>:<file>
    // fails this way once <file> exists. Never passed on to the tests.
    // Round 10: honoured only in a runner started from a test
    // (AGENT_BRIDGE_TEST_DEPTH >= 1); a top-level runner ignores it.
    const crash = testDepth() >= 1 && /^(throw|reject|exit):(.+)$/.exec(process.env.AGENT_BRIDGE_TEST_CRASH ?? "");
    const crashTimer = crash && setInterval(() => {
      if (!fs.existsSync(crash[2])) return;
      clearInterval(crashTimer);
      if (crash[1] === "throw") throw new Error("test hook: crash after spawn");
      if (crash[1] === "reject") Promise.reject(new Error("test hook: rejection after spawn"));
      else { say("agent-bridge run-tests: test hook: process.exit after spawn\n"); process.exit(3); }
    }, 100);
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      const cleanUp = () => {
        clearTimeout(escalation);
        clearInterval(crashTimer);
        const output = log ? Buffer.concat(chunks).toString() : null;
        const result = finishRun(run, { status, output, log });
        cleaned = true;
        for (const sig of signals) process.off(sig, onSignal);
        process.off("exit", onExit);
        process.off("uncaughtException", onCrash);
        process.off("unhandledRejection", onCrash);
        if (caught) result.status = 128 + (os.constants.signals[caught] ?? 1);
        else if (leaked && result.status === 0) result.status = 1; // a test leaking a process is a defect
        resolve(result);
      };
      // Wait until the whole tree is gone (bounded: the escalation SIGKILLs
      // it, then GROUP_GONE_GRACE_MS at most), THEN clean up.
      const wait = () => {
        if (groupGone() || (killedAt !== null && Date.now() - killedAt > GROUP_GONE_GRACE_MS)) return cleanUp();
        setTimeout(wait, 100);
      };
      if (caught) return wait();
      // Round 10: on a normal 'close' a process a test started and left
      // running (still in the tests' group) would be orphaned and its TMPDIR
      // — this run's folder — deleted under it. Allow LEAK_GRACE_MS for the
      // tree's last exits to be reaped; if the group still has a process, it
      // gets the same stop path as a signal, and the run fails.
      const leakDeadline = Date.now() + LEAK_GRACE_MS;
      const settle = () => {
        if (caught) return wait();
        if (groupGone()) return cleanUp();
        if (Date.now() < leakDeadline) return void setTimeout(settle, 100);
        leaked = true;
        process.stderr.write(`agent-bridge run-tests: the test run left processes behind (process group ${child.pid} still running after its tests ended): stopping them before removing its scratch; a test must end every process it starts\n`);
        stop("SIGTERM");
        wait();
      };
      settle();
    };
    child.on("error", () => { if (child.pid === undefined) finish(null); });
    child.on("close", (code) => { closed = true; finish(code); });
  });
}

/**
 * v0.7.7 round 6: everything runTestFiles did before spawning — the depth
 * guard, the base (marked when the runner creates it), its lock, the
 * leftover sweep (round 8), the snapshots and the per-run folder. Returns
 * { refusedResult } when the run must not start, else what finishRun needs
 * plus the command.
 */
function prepareRun(files, { timeoutMs, cwd, nested }) {
  // #142 round 4: too deep in a runner tree — refuse before making or
  // spawning anything (the same guard as the CLI entry point, for a caller
  // that imports this function).
  const depth = testDepth();
  const refused = (line) => {
    process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
    return { refusedResult: { status: 1, timeoutMs, tmpDir: null, tempCheck: "not-run", refused: true } };
  };
  if (depth >= MAX_TEST_DEPTH) return refused(depthRefusal(depth));
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  // Drop NODE_TEST_CONTEXT: a parent node:test run sets it for ITS children, and a
  // child that inherits it logs "node:test run() is being called recursively within
  // a test file. skipping running files" and exits 0 without running anything.
  // #142 round 4 (review, MEDIUM): drop the nested opt-in and the file list
  // too. Before, every child got AGENT_BRIDGE_NESTED_RUNNER=1 and inherited
  // AB_TEST_FILES, so the "explicit" opt-in at the CLI entry point was always
  // present one level down. A test that really needs a nested run sets both
  // itself; every child carries AGENT_BRIDGE_TEST_DEPTH = this depth + 1.
  const { NODE_TEST_CONTEXT, AGENT_BRIDGE_NESTED_RUNNER, AB_TEST_FILES, AGENT_BRIDGE_TEST_CRASH, ...env } = process.env;
  // v0.7.7: no fallback — a per-run folder too long for tsx's pipe refuses
  // before anything is made.
  const tooLong = tooLongRefusal({ env });
  if (tooLong) return refused(tooLong);
  const baseDir = testTmpBase({ env });
  // #113 round 2 (brief bb6d6dbe): a NESTED runner — one started by a test
  // running under an outer runner — checks ONLY its own per-run folder: the
  // outer run's base is in flight and not this run's to judge.
  // v0.7.7: a run is NESTED when it is inside a runner tree (depth >= 1, #142
  // round 4, or the explicit opt-in) AND its base is locked by a live run (its
  // outer run). A run inside a tree given its OWN free base (the CLI tests in
  // test/v113 and test/v077) is a genuine top-level run over that base: it
  // takes the base's lock, judges the base and removes it when empty. A run
  // OUTSIDE any tree (depth 0: a rebuilt env) on a locked base is refused by
  // the lock below, never nested.
  const isNested = nested ?? ((depth >= 1 || AGENT_BRIDGE_NESTED_RUNNER === "1") && liveLockHolder(baseDir) !== null);
  // Round 10: when this run started — finishRun exempts an ownerless numeric
  // folder in the base only if it was created after this.
  const startedAt = Date.now();
  let lock = null;
  let baseBefore = null;
  let osBefore = null;
  const osTmp = realTmpRoot(env);
  if (!isNested) {
    // v0.7.7 round 7: a base the runner creates carries BASE_MARKER; an
    // existing folder (AGENT_BRIDGE_TEST_TMP may name any) is never marked
    // (round 10: makeBase, shared with acquireRunLock and perRunTmpDir).
    try {
      makeBase(baseDir);
    } catch (e) {
      return refused(`agent-bridge run-tests: refusing to start: cannot create ${baseDir}: ${e.message}`);
    }
    const got = acquireRunLock(baseDir);
    if (got.refusal) return refused(got.refusal);
    lock = got;
    // v0.7.7: a run killed before its cleanup left its folder here. Judge
    // every such leftover (sweepLeftovers: delete it once measured not in
    // use) BEFORE the snapshot, so a kept one counts as pre-existing.
    sweepLeftovers(baseDir);
    baseBefore = new Set(listDir(baseDir));
    osBefore = snapshotScratch(osTmp);
  }
  // #113: this run's scratch folder, given to EVERY child as TMPDIR/TMP/TEMP
  // and removed when the run ends.
  let tmp;
  try {
    tmp = perRunTmpDir({ env });
  } catch (e) {
    lock?.release();
    return refused(String(e.message));
  }
  // #142 round 3 (the runaway of 2026-11-02): every child is marked as being
  // inside a test-runner tree (AGENT_BRIDGE_TEST_RUN=1). Any runner the suite
  // itself spawns sees that marker on entry and refuses to start a SECOND
  // full suite. The opt-in for a genuinely nested run is at the CLI entry
  // point below; the base's lock (v0.7.7) catches a runner whose env was rebuilt.
  const opts = {
    cwd,
    shell: process.platform === "win32",
    env: { ...env, AGENT_BRIDGE_TEST_RUN: "1", AGENT_BRIDGE_TEST_DEPTH: String(depth + 1), AGENT_BRIDGE_TEST_TIMEOUT_MS: String(timeoutMs), AGENT_BRIDGE_REAL_TMPDIR: osTmp, TMPDIR: tmp.dir, TMP: tmp.dir, TEMP: tmp.dir },
  };
  const args = ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files];
  return { command: npx, args, opts, timeoutMs, tmp, isNested, lock, baseDir, baseBefore, osBefore, osTmp, env, startedAt };
}

/**
 * v0.7.7 round 10: whether a numeric folder that appeared in the base during
 * this run is ANOTHER run's (not judged here) rather than a stray this run's
 * tree left (judged). Another run's: its owner file names a live pid other
 * than this runner's (a rare double run past the lock, or a nested run), or
 * it has no owner file yet, was created after this run started and is under
 * CREATING_MS old (a run between its mkdir and its owner file). Anything
 * else — an owner file naming a dead pid or this runner, or no owner file
 * and over a minute old — is a stray. A test of this run writes into the run
 * folder, never the base, so nothing of this run's is exempted by mistake.
 */
function isOtherRunsFolder(dir, startedAt) {
  let st;
  try { st = fs.lstatSync(dir); } catch { return false; }
  if (!st.isDirectory()) return false;
  const owner = readOwner(dir);
  if (owner) return owner.pid > 0 && owner.pid !== process.pid && pidAlive(owner.pid);
  const created = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  return created >= startedAt && Date.now() - st.mtimeMs < CREATING_MS;
}

/**
 * v0.7.7 rounds 7 and 9: remove a base when it is empty (#113 round 2: an
 * empty base was left behind on the owner's machine) — rmdir only, so any
 * entry in it stays. The marker goes only with the base: it is unlinked, the
 * rmdir tried, and if the rmdir fails (another run's folder or lock appeared
 * meanwhile, or a leftover stays) the marker is written back, so a marked
 * base never loses its marker while anything is in it. A base without the
 * marker is never marked. Returns true when the base was removed.
 */
export function removeBaseIfEmpty(baseDir) {
  const marker = path.join(baseDir, BASE_MARKER);
  let marked = false;
  try { fs.unlinkSync(marker); marked = true; } catch { /* unmarked base */ }
  try {
    fs.rmdirSync(baseDir);
    return true;
  } catch {
    if (marked) { try { fs.writeFileSync(marker, ""); } catch { /* the base itself went meanwhile */ } }
    return false;
  }
}

/** The base, and the default base's parent (<repo root>/tmp) when nothing else is in it. */
function removeBase({ baseDir, env }) {
  removeBaseIfEmpty(baseDir);
  if (!(env.AGENT_BRIDGE_TEST_TMP && env.AGENT_BRIDGE_TEST_TMP.trim())) {
    try { fs.rmdirSync(path.dirname(baseDir)); } catch { /* holds other files (logs): stays */ }
  }
}

/**
 * The cleanup and verification after the child exits (pass, fail or signal).
 * `status` is the child's exit code (null when it died by a signal); with
 * `log`, `output` is the child's captured output, written to the log with the
 * summary lines re-printed to stdout.
 */
function finishRun(run, { status, output, log }) {
  const { timeoutMs, tmp, isNested, lock, baseDir, baseBefore, osBefore, osTmp, startedAt } = run;
  if (log && output !== null) {
    try { fs.writeFileSync(log, output); } catch { /* the log is best-effort; the run's exit code is the gate */ }
    for (const line of summaryLines(output)) process.stdout.write(`${line}\n`);
  }
  const left = [];
  // Pass or fail (#113): the run's scratch folder never outlives the run. Best
  // effort by design — cleanup must never mask a test failure with a throw.
  // #113 round 3: restoreWriteAndRemove — a read-only subfolder (a test's
  // chmod 0444) must not let the whole tree survive the run.
  restoreWriteAndRemove(tmp.dir);
  if (fs.existsSync(tmp.dir)) left.push(`${tmp.dir} (still present after the run)`);
  if (!isNested) {
    // v0.7.7: a new entry in the base was made by this run's tree and is
    // judged — WHILE this run still holds the lock (round 9), so no run can
    // start in between. Except another run's folder (round 10:
    // isOtherRunsFolder — a live other runner, or a run mid-creation): it is
    // that run's to judge and remove, and a later sweep's to judge if left.
    for (const name of listDir(baseDir)) {
      const dir = path.join(baseDir, name);
      if (baseBefore.has(name) || dir === tmp.dir) continue;
      if (/^\d+$/.test(name) && isOtherRunsFolder(dir, startedAt)) continue;
      left.push(dir);
    }
    lock.release();
    removeBase(run);
    // v0.7.7: the OS temp folder is shared with every other process (parallel
    // runs in other workspaces, any tool), so new scratch-named entries there
    // are only NAMED — a warning, never a failure.
    const fresh = [...snapshotScratch(osTmp)].filter((n) => !osBefore.has(n)).map((n) => path.join(osTmp, n));
    if (fresh.length > 0) {
      process.stderr.write(`temp warning: ${fresh.length} new scratch-named entr${fresh.length === 1 ? "y" : "ies"} in the OS temp folder (shared with other processes, not judged): ${fresh.join(", ")}\n`);
    }
  }
  const tempFailure = left.length > 0;
  if (tempFailure) {
    process.stderr.write(`temp check: ${left.length} left behind:\n${left.join("\n")}\n`);
  } else {
    process.stdout.write("temp check: 0 left behind\n");
  }
  return { status: tempFailure ? 1 : status ?? 1, timeoutMs, tmpDir: tmp.dir, tempCheck: tempFailure ? "left-behind" : "clean" };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  // #142 round 3 (the runaway of 2026-11-02): a runner that finds itself
  // ALREADY inside a runner's child tree (AGENT_BRIDGE_TEST_RUN=1, set on
  // every child's env by runTestFiles above) REFUSES to start — non-zero
  // exit, one clear line — unless the caller explicitly opts into a nested
  // run (AGENT_BRIDGE_NESTED_RUNNER=1) AND names specific files
  // (AB_TEST_FILES, ":"-separated). Without both, an imported scripts/test.mjs
  // delegating here from a dev-tree test process started the full suite again
  // (~70 concurrent suites). A nested run NEVER falls back to the whole suite:
  // no file list means refuse, the same as no opt-in.
  // #142 round 4: and at depth >= 2 it refuses even with both — checked
  // first, before --log creates any folder.
  const depth = testDepth();
  if (depth >= MAX_TEST_DEPTH) {
    process.stderr.write(depthRefusal(depth));
    process.exit(1);
  }
  const alreadyInside = process.env.AGENT_BRIDGE_TEST_RUN === "1";
  const nestedOptIn = process.env.AGENT_BRIDGE_NESTED_RUNNER === "1";
  const nestedFiles = (process.env.AB_TEST_FILES ?? "").split(path.delimiter).filter((f) => f && f.endsWith(".test.ts"));
  if (alreadyInside && !(nestedOptIn && nestedFiles.length > 0)) {
    process.stderr.write("agent-bridge run-tests: refusing to start: AGENT_BRIDGE_TEST_RUN is already set (this process is a test runner's child); to run a nested suite, set AGENT_BRIDGE_NESTED_RUNNER=1 and name the files in AB_TEST_FILES\n");
    process.exit(1);
  }
  // v0.7.7: a per-run folder too long for tsx's pipe refuses here too, before
  // --log creates any folder (runTestFiles repeats the check for importers).
  const tooLong = tooLongRefusal();
  if (tooLong) {
    process.stderr.write(`${tooLong}\n`);
    process.exit(1);
  }
  // v0.7.0 Part 1: --log <path> (npm passes it through after --). Everything
  // after a bare "--" (npm's own separator) is dropped; the first --log wins.
  const argv = process.argv.slice(2).filter((a, i, all) => !(a === "--" && i === all.indexOf("--")));
  const i = argv.indexOf("--log");
  const log = resolveLogPath(i !== -1 ? argv[i + 1] : undefined);
  // AB_TEST_FILES: absolute file paths, ":"-separated (the suite's own CLI test).
  // Positional args ending in .test.ts (relative or absolute) restrict the run
  // to those files, so a gate can target one suite without the env var.
  const positional = argv.filter((a) => a.endsWith(".test.ts"));
  // The agent mesh needs Node 24.7+ (ML-KEM and ML-DSA in node:crypto). Its test files are left out of a
  // whole-suite run on an older Node, and said so; name them in the arguments to run them anyway.
  const [nMajor, nMinor] = process.versions.node.split(".").map(Number);
  const meshNodeOk = nMajor > 24 || (nMajor === 24 && nMinor >= 7);
  if (!meshNodeOk && positional.length === 0 && nestedFiles.length === 0) {
    process.stdout.write(`agent-bridge run-tests: Node ${process.versions.node} is older than 24.7, so the mesh-*.test.ts files are not run (the mesh gateway needs Node 24.7+)\n`);
  }
  // #142 round 3: a nested run NEVER runs the whole suite — with a file list
  // there is no directory fallback at all.
  const files = nestedFiles.length > 0
    ? nestedFiles
    : alreadyInside && nestedOptIn
      ? []
      : positional.length > 0
        ? positional
        : fs.readdirSync("test").filter((n) => n.endsWith(".test.ts") && (meshNodeOk || !n.startsWith("mesh-"))).sort().map((n) => `test/${n}`);
  if (alreadyInside && nestedOptIn && files.length === 0) {
    process.stderr.write("agent-bridge run-tests: refusing to start: a nested run must name specific files in AB_TEST_FILES; it never runs the whole suite\n");
    process.exit(1);
  }
  // v0.7.7 round 6: the async variant, so a Ctrl-C or kill still cleans up.
  process.exit((await runTestFilesWithSignals(files, { log })).status);
}
