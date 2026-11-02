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
// FAILS the run before anything starts — there is no fallback. A top-level run
// holds <base>/run.lock (round 6: pid, start time, host) for its lifetime, so a second top-level run on
// the same base refuses even when its env was rebuilt (2026-11-02: ~70
// concurrent suites). The leftover check judges only this run's per-run folder
// and base; new scratch in the OS temp folder is a warning line, never a failure.
import * as fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as os from "node:os";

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

/** v0.7.7: the lock file a live top-level run holds in its base (contents: its pid). */
export const LOCK_NAME = "run.lock";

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
 */
export function perRunTmpDir({ root = packageRoot, env = process.env } = {}) {
  const base = testTmpBase({ root, env });
  for (let n = 1; ; n++) {
    const dir = path.join(base, String(n));
    const budget = tsxPipeBudget(dir);
    if (!budget.ok) throw new Error(tooLongMessage(dir, budget));
    fs.mkdirSync(base, { recursive: true });
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    process.stderr.write(`per-run tmp: ${dir}\n`);
    return { dir, base: "workspace", baseDir: base };
  }
}

/**
 * v0.7.7 round 6 (review, MEDIUM — pid reuse): the longest a run.lock counts
 * as live, whatever its pid says. The runner enforces no overall run timeout
 * (only the per-test --test-timeout, testTimeoutMs below), so this is a fixed,
 * generous ceiling: far longer than any full suite, short enough that a dead
 * run's lock whose pid was reused does not block the base for ever.
 */
export const LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * v0.7.7 round 6: the run.lock contents — one value per line: pid, start time
 * (ms since the epoch), hostname, and a random token so two locks never read
 * the same. The pid comes first, so a lock written by an older runner (just
 * the pid) still parses.
 */
function lockContents(pid, startedAt, host) {
  return `${pid}\n${startedAt}\n${host}\n${randomUUID()}\n`;
}

/** v0.7.7 round 6: <base>/run.lock parsed, or null when there is none. Unparseable contents give pid NaN (stale). */
function readLock(base) {
  let raw;
  try { raw = fs.readFileSync(path.join(base, LOCK_NAME), "utf8"); } catch { return null; }
  const [pid, startedAt, host] = raw.split("\n").map((l) => l.trim());
  return { raw, pid: Number.parseInt(pid, 10), startedAt: startedAt ? Number(startedAt) : null, host: host || null };
}

/**
 * v0.7.7 round 6: whether a parsed lock belongs to a live run. Stale when the
 * pid is not a positive integer, the lock names another host (its pid means
 * nothing here), it is older than maxAgeMs (a reused pid), or the pid is dead.
 * Liveness: Node docs (https://nodejs.org/api/process.html, Signal events,
 * read 2026-11-02): "0 can be sent to test for the existence of a process, it
 * has no effect if the process exists, but will throw an error if the process
 * does not exist" — EPERM means it exists but is not ours.
 */
function lockIsLive(held, { host = os.hostname(), now = Date.now(), maxAgeMs = LOCK_MAX_AGE_MS } = {}) {
  if (!held || !Number.isInteger(held.pid) || held.pid <= 0) return false;
  if (held.host !== null && held.host !== host) return false;
  if (held.startedAt !== null && !(now - held.startedAt <= maxAgeMs)) return false;
  try { process.kill(held.pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

/**
 * v0.7.7 (the recursion of 2026-11-02): take <base>/run.lock for a top-level
 * run. Returns { release, tookOverFrom } or { refusal }: a lock held by a LIVE
 * run other than ours refuses; a stale lock (lockIsLive above) is taken over,
 * and tookOverFrom names the dead holder's pid so the caller can reclaim what
 * that run left. Independent of env vars, so a runner started with a rebuilt
 * env on the same base still refuses.
 * Hand-rolled, justified per the owner rules §3: what was checked — Node's fs
 * (corpora/vendor/nodejs/fs.md) has no lock API; its exclusive-create flag
 * "'wx': Like 'w' but fails if the path exists" (fs.md:9264) is the atomic
 * primitive used here.
 * v0.7.7 round 6 (review, LOW — takeover race): two runs that both judged the
 * same lock stale both unlinked it, so the second unlinked the FIRST run's
 * fresh lock and both ran. A takeover now renames the lock to a name only this
 * call uses (a rename is atomic: of two renames of one file, one gets ENOENT),
 * then checks the moved file is the very lock it judged stale. If another run
 * re-created the lock in between, the moved file is that run's live lock: it
 * is linked back (fs.linkSync fails with EEXIST rather than overwrite) and the
 * lock is judged again, so this run refuses. `onStale` is a test seam called
 * between the stale verdict and the takeover, to force that interleaving.
 */
export function acquireRunLock(base, { pid = process.pid, host = os.hostname(), maxAgeMs = LOCK_MAX_AGE_MS, onStale = null } = {}) {
  const lock = path.join(base, LOCK_NAME);
  fs.mkdirSync(base, { recursive: true });
  const mine = lockContents(pid, Date.now(), host);
  let tookOverFrom = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.writeFileSync(lock, mine, { flag: "wx" });
      const release = () => {
        try { if (fs.readFileSync(lock, "utf8") === mine) fs.unlinkSync(lock); } catch { /* already gone */ }
      };
      return { release, tookOverFrom };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const held = readLock(base);
    if (held === null) continue; // released between our create and our read: create again
    if (held.pid !== pid && lockIsLive(held, { host, maxAgeMs })) {
      return { refusal: `agent-bridge run-tests: refusing to start: another test run (pid ${held.pid}) holds ${lock}; one top-level run per base — wait for it, or set AGENT_BRIDGE_TEST_TMP to another folder inside the workspace\n` };
    }
    // Stale (dead or reused pid, too old, another host, unreadable) or our own: take it over.
    onStale?.();
    const aside = `${lock}.${pid}-${randomUUID()}`;
    try {
      fs.renameSync(lock, aside);
    } catch (e) {
      if (e.code === "ENOENT") continue; // another run moved it first: judge again
      throw e;
    }
    let moved = null;
    try { moved = fs.readFileSync(aside, "utf8"); } catch { /* vanished */ }
    if (moved !== held.raw) {
      // Not the lock we judged: another run's fresh lock. Put it back, judge again.
      try { fs.linkSync(aside, lock); } catch { /* a newer lock is already in place */ }
    } else if (held.pid !== pid) {
      tookOverFrom = held.pid;
    }
    try { fs.unlinkSync(aside); } catch { /* gone */ }
  }
  return { refusal: `agent-bridge run-tests: refusing to start: could not take ${lock}\n` };
}

/** v0.7.7: the live pid holding <base>/run.lock, or null (no lock, unreadable, or stale — round 6: see lockIsLive). */
export function liveLockHolder(base, opts = {}) {
  const held = readLock(base);
  return lockIsLive(held, opts) ? held.pid : null;
}

/**
 * v0.7.7 round 6 (review, MEDIUM): after a stale-lock takeover, remove the
 * per-run folders the dead run left (an interrupted run skips its cleanup).
 * Only real directories with all-digit names — the names perRunTmpDir makes —
 * are removed (a symlink is never followed); while the lock was stale no live
 * run used this base, so every such folder is the dead run's. Uses the
 * permission-restoring removal (restoreWriteAndRemove). Returns the names.
 */
export function reclaimDeadRunFolders(base) {
  const names = [];
  for (const name of listDir(base)) {
    if (!/^\d+$/.test(name)) continue;
    try { if (!fs.lstatSync(path.join(base, name)).isDirectory()) continue; } catch { continue; }
    restoreWriteAndRemove(path.join(base, name));
    names.push(name);
  }
  return names;
}

/** v0.7.7: a folder's entry names, minus the lock file; [] when it does not exist. */
const listDir = (dir) => {
  try { return fs.readdirSync(dir).filter((n) => n !== LOCK_NAME); } catch { return []; }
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

/**
 * v0.7.7 round 6 (review, MEDIUM): the CLI entry point's run. The same
 * prepare/finish as runTestFiles, but the child is spawned asynchronously so
 * this process can act on SIGINT/SIGTERM: spawnSync blocks the event loop, and
 * Node runs a signal listener only on the event loop, so a Ctrl-C (or a kill)
 * used to end the runner by the signal's default action — skipping its
 * cleanup and leaving tmp/abt/run.lock and the per-run folder behind. Node
 * docs (https://nodejs.org/api/process.html, Signal events, read 2026-11-02):
 * "'SIGTERM' and 'SIGINT' have default handlers on non-Windows platforms that
 * reset the terminal mode before exiting with code 128 + signal number. If one
 * of these signals has a listener installed, its default behavior will be
 * removed (Node.js will no longer exit)." On a signal the listener kills the
 * child's whole process group (POSIX: the child leads its own group, so the
 * npx -> tsx -> node --test -> test-file chain dies together), waits for it to
 * exit, removes the run folder and releases the lock (finishRun), then exits
 * with 128 + the signal number. A second signal while cleaning up is ignored.
 */
export function runTestFilesWithSignals(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), log = null } = {}) {
  const run = prepareRun(files, { timeoutMs, cwd, nested: null });
  if (run.refusedResult) return Promise.resolve(run.refusedResult);
  const group = process.platform !== "win32";
  return new Promise((resolve) => {
    const child = spawn(run.command, run.args, { ...run.opts, stdio: log ? ["inherit", "pipe", "pipe"] : "inherit", detached: group });
    const chunks = [];
    if (log) {
      child.stdout.on("data", (d) => chunks.push(d));
      child.stderr.on("data", (d) => chunks.push(d));
    }
    let caught = null;
    const killTree = (sig) => {
      try { if (group) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* already gone */ }
    };
    const onSignal = (sig) => {
      if (caught) return;
      caught = sig;
      process.stderr.write(`agent-bridge run-tests: ${sig} received: stopping the test run and removing its scratch\n`);
      killTree(sig);
      // A child that ignores the signal is killed outright after 5 s.
      setTimeout(() => killTree("SIGKILL"), 5000).unref();
    };
    // SIGALRM too: a time cap such as `perl -e 'alarm N; exec ...'` stops the run with it.
    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM"].filter((s) => s in os.constants.signals);
    for (const sig of signals) process.on(sig, onSignal);
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      const output = log ? Buffer.concat(chunks).toString() : null;
      const result = finishRun(run, { status, output, log });
      for (const sig of signals) process.off(sig, onSignal);
      if (caught) result.status = 128 + (os.constants.signals[caught] ?? 1);
      resolve(result);
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      // The leader may exit before the rest of its group: make sure none of it outlives the run.
      if (caught) killTree("SIGKILL");
      finish(code);
    });
  });
}

/**
 * v0.7.7 round 6: everything runTestFiles did before spawning — the depth
 * guard, the base's lock (reclaiming a dead run's folders on a stale-lock
 * takeover), the snapshots and the per-run folder. Returns { refusedResult }
 * when the run must not start, else what finishRun needs plus the command.
 */
function prepareRun(files, { timeoutMs, cwd, nested }) {
  // #142 round 4: too deep in a runner tree — refuse before making or
  // spawning anything (the same guard as the CLI entry point, for a caller
  // that imports this function).
  const depth = testDepth();
  const refused = (line) => {
    process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
    return { refusedResult: { status: 1, timeoutMs, tmpDir: null, tmpBase: null, tempCheck: "not-run", refused: true } };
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
  const { NODE_TEST_CONTEXT, AGENT_BRIDGE_NESTED_RUNNER, AB_TEST_FILES, ...env } = process.env;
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
  let lock = null;
  let baseBefore = null;
  let osBefore = null;
  const osTmp = realTmpRoot(env);
  if (!isNested) {
    const got = acquireRunLock(baseDir);
    if (got.refusal) return refused(got.refusal);
    lock = got;
    // v0.7.7 round 6 (review, MEDIUM): a run killed before its cleanup left
    // its per-run folder(s) here. Taking over its stale lock, reclaim them
    // BEFORE the snapshot — otherwise they count as pre-existing, are never
    // judged or removed, and keep the base from ever being removed.
    if (got.tookOverFrom !== null) {
      const reclaimed = reclaimDeadRunFolders(baseDir);
      if (reclaimed.length > 0) {
        process.stderr.write(`per-run tmp: reclaimed ${reclaimed.length} folder${reclaimed.length === 1 ? "" : "s"} left by a dead run (pid ${got.tookOverFrom}) in ${baseDir}: ${reclaimed.join(", ")}\n`);
      }
    }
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
  return { command: npx, args, opts, timeoutMs, tmp, isNested, lock, baseDir, baseBefore, osBefore, osTmp, env };
}

/**
 * The cleanup and verification after the child exits (pass, fail or signal).
 * `status` is the child's exit code (null when it died by a signal); with
 * `log`, `output` is the child's captured output, written to the log with the
 * summary lines re-printed to stdout.
 */
function finishRun(run, { status, output, log }) {
  const { timeoutMs, tmp, isNested, lock, baseDir, baseBefore, osBefore, osTmp, env } = run;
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
    // v0.7.7: the base is this run's alone while it holds the lock, so EVERY
    // new entry in it (not just scratch-named ones) was made by this run's
    // tree and is judged. The lock is released first; then the base is
    // removed when empty (#113 round 2: an empty base was left behind on the
    // owner's machine) — rmdir only, so pre-existing entries stay.
    lock.release();
    for (const name of listDir(baseDir)) {
      if (baseBefore.has(name) || path.join(baseDir, name) === tmp.dir) continue;
      left.push(path.join(baseDir, name));
    }
    try { fs.rmdirSync(baseDir); } catch { /* not empty: a pre-existing entry or a leftover stays */ }
    // The default base's parent (<repo root>/tmp) too, when nothing else is in it.
    if (!(env.AGENT_BRIDGE_TEST_TMP && env.AGENT_BRIDGE_TEST_TMP.trim())) {
      try { fs.rmdirSync(path.dirname(baseDir)); } catch { /* holds other files (logs): stays */ }
    }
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
  return { status: tempFailure ? 1 : status ?? 1, timeoutMs, tmpDir: tmp.dir, tmpBase: tmp.base, tempCheck: tempFailure ? "left-behind" : "clean" };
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
  // #142 round 3: a nested run NEVER runs the whole suite — with a file list
  // there is no directory fallback at all.
  const files = nestedFiles.length > 0
    ? nestedFiles
    : alreadyInside && nestedOptIn
      ? []
      : positional.length > 0
        ? positional
        : fs.readdirSync("test").filter((n) => n.endsWith(".test.ts")).sort().map((n) => `test/${n}`);
  if (alreadyInside && nestedOptIn && files.length === 0) {
    process.stderr.write("agent-bridge run-tests: refusing to start: a nested run must name specific files in AB_TEST_FILES; it never runs the whole suite\n");
    process.exit(1);
  }
  // v0.7.7 round 6: the async variant, so a Ctrl-C or kill still cleans up.
  process.exit((await runTestFilesWithSignals(files, { log })).status);
}
