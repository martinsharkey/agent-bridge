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
// a rule"): the runner keeps every run's scratch OUT of the repo tree. Before
// this, a full suite left ~165 GB of mkdtemp folders in os.tmpdir() and filled
// the owner's disk. The run's scratch folder is <repo parent>/.abt/<pid>-<n>
// (the repo's PARENT folder, so test/v062's repo-wide tool-list sweep never
// sees it; a SHORT base, because tsx creates its IPC unix socket inside TMPDIR
// and macOS limits a socket path to ~104 bytes — a .agent-bridge-test-tmp/
// run-<pid>-<n>/tsx-<uid>/<pid>.pipe path overflowed it with EINVAL), every
// child gets it as TMPDIR/TMP/TEMP so anything that honours the OS temp folder
// lands there too, and the folder is removed when the run ends — pass or fail
// — in a finally, followed by a verification step (the owner's ruling, 2026-11-01:
// "The testing should have a step that ensures temp files are removed once
// everything passes"): any NEW agent-bridge scratch entry left in the OS temp
// folder or the per-run base FAILS the run with a non-zero exit, even if every
// test passed. AGENT_BRIDGE_TEST_TMP overrides the base folder for the whole
// suite.
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as os from "node:os";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// #113 round 4 (lead run, 2026-11-02): the REAL OS temp root, captured at
// module load — BEFORE any run overrides TMPDIR for its children. Under an
// outer runner, a child's os.tmpdir() is the outer run's per-run folder
// (<workspace>/dev/.abt/<pid>-1, ~96 bytes on this machine), NOT the short
// system temp folder; nesting a "short" base inside it overflowed the tsx
// socket budget (macOS sun_path ~104 bytes) and every override-path
// assertion in test/v113 failed. The runner passes this root to every child
// as AGENT_BRIDGE_REAL_TMPDIR; tests and the perRunTmpDir fallback build
// their SHORT folders there instead of trusting os.tmpdir().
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

let runCounter = 0;

// #113 follow-up: the scratch-name prefixes the verification step snapshots and
// diffs. ab-* / ab<digit>* / agent-bridge-* are the prefixes tests' mkdtemp
// calls use (see the #113 sweep); abt-* is the short per-run fallback under
// os.tmpdir(). Everything else in a temp folder is not ours to judge.
const SCRATCH_PREFIXES = ["ab-", "agent-bridge-", "abt-"];
const isScratch = (name) => SCRATCH_PREFIXES.some((p) => name.startsWith(p)) || /^ab\d/.test(name);

/**
 * #113 follow-up: the worst-case tsx IPC socket path inside a candidate
 * per-run folder. tsx lays its pipe at <TMPDIR>/tsx-<uid>/<pid>.pipe; the
 * tail can vary a little (pid digits), so allow 20 characters for it.
 */
function worstCaseSocketPath(dir) {
  const uid = (typeof process.getuid === "function" ? process.getuid() : 0).toString();
  // #113 round 3: the tail beyond TMPDIR is `/tsx-<uid>/` + <pid>.pipe. A pid
  // is at most 7 digits and ".pipe" is 5 characters, so 12 characters cover
  // the worst case exactly (the earlier blanket 20 double-counted the uid
  // segment's own allowance and wrongly rejected short-enough folders —
  // every AGENT_BRIDGE_TEST_TMP override in test/v113 from a deep worktree
  // silently fell back). macOS sun_path is 104 bytes including the NUL;
  // the 100 budget keeps the original headroom.
  return dir.length + `/tsx-${uid}/`.length + 12;
}

/**
 * #113: the per-run scratch folder every child process sees as its temp folder.
 * `base` is AGENT_BRIDGE_TEST_TMP when set, else <repo parent>/.abt (short: see
 * the header); the run id is the runner's pid plus a counter, so nested runner
 * invocations (a test exercising this same function) never collide. If the
 * worst-case tsx socket path inside the folder would exceed 100 bytes (macOS's
 * sun_path limit is 104; the headroom keeps us safe), fall back to a short
 * per-run folder under os.tmpdir() — still per-run, still removed in the
 * finally, so nothing is left behind either way. Which base was used is
 * reported on stderr.
 */
export function perRunTmpDir({ root = packageRoot, env = process.env, runId = `${process.pid}-${++runCounter}`, tmpdir = () => realTmpRoot(env) } = {}) {
  const base = env.AGENT_BRIDGE_TEST_TMP && env.AGENT_BRIDGE_TEST_TMP.trim()
    ? env.AGENT_BRIDGE_TEST_TMP
    : path.join(path.dirname(root), ".abt");
  const dir = path.join(base, `${runId}`);
  if (worstCaseSocketPath(dir) <= 100) {
    fs.mkdirSync(dir, { recursive: true });
    process.stderr.write(`per-run tmp (workspace base): ${dir}\n`);
    // #113 round 3: baseDir is reported explicitly (null on the fallback
    // below), so the runner knows which base folder to remove when this run's
    // folder was its last entry — and never mistakes the OS temp root for one.
    return { dir, base: "workspace", baseDir: path.dirname(dir), fallbackDirs: [] };
  }
  // Too long for tsx's IPC pipe: a short per-run folder under the REAL OS temp
  // root. #113 round 4: never os.tmpdir() here — under an outer runner that is
  // the outer run's per-run folder (deep), and the fallback folder planted
  // there overflowed the very budget it exists to protect. realTmpRoot(env)
  // prefers AGENT_BRIDGE_REAL_TMPDIR (passed by the parent runner) and falls
  // back to the root captured at module load, before TMPDIR was overridden.
  // #113 round 3: the fallback's own base (the abt- folder's parent) is
  // reported in fallbackDirs so the runner can remove it when empty — an
  // empty fallback base must not outlive the run either.
  const short = fs.mkdtempSync(path.join(tmpdir(), "abt-"));
  process.stderr.write(`per-run tmp: ${dir} would overflow tsx's IPC socket path; using ${short}\n`);
  return { dir: short, base: "os-tmpdir", baseDir: null, fallbackDirs: [path.dirname(short)] };
}

/**
 * #113 follow-up (owner ruling, 2026-11-01): snapshot the agent-bridge scratch
 * entries in a folder (names only), so the post-run check can diff them.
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
// #113 follow-up (owner ruling): after the per-run folder is removed, a
// verification step diffs the agent-bridge scratch entries in the OS temp
// folder and the per-run base. Any NEW entry FAILS the run with a non-zero
// exit even when every test passed, and one result line is printed either way
// ("temp check: 0 left behind" / "temp check: N left behind: ...").
export function runTestFiles(files, { timeoutMs = testTimeoutMs(), cwd = process.cwd(), stdio = "inherit", log = null, nested = null } = {}) {
  // #142 round 4: too deep in a runner tree — refuse before making or
  // spawning anything (the same guard as the CLI entry point, for a caller
  // that imports this function).
  const depth = testDepth();
  if (depth >= MAX_TEST_DEPTH) {
    process.stderr.write(depthRefusal(depth));
    return { status: 1, timeoutMs, tmpDir: null, tmpBase: null, tempCheck: "not-run", refused: true };
  }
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
  // #113 round 2 (brief bb6d6dbe): a NESTED runner — one started by a test
  // running under an outer runner — must check ONLY its own per-run folder and
  // skip the global diff. The outer runner sets AGENT_BRIDGE_NESTED_RUNNER on
  // its children; a child that inherits it (or is constructed with nested:
  // true) verifies only what THIS run made. Without this, the nested runner's
  // post-run diff inspects the OUTER run's per-run folder while the outer run
  // is still in flight and its sibling fixtures' scratch lives there, so every
  // nested run failed with bogus "left behind" entries that belong to the
  // outer run, not this one.
  // #113 round 3: a run is NESTED only when it shares the outer run's spaces.
  // AGENT_BRIDGE_NESTED_RUNNER=1 alone (inherited from the outer runner) keeps
  // round-2 semantics: check only this run's own per-run folder. But a run
  // given its OWN isolated AGENT_BRIDGE_TEST_TMP base is a genuine top-level
  // run over that base — it must watch the base, remove it when empty and be
  // able to fail on scratch planted beside its per-run folder (the CLI-entry
  // and escapee tests in test/v113 depend on exactly that).
  // #142 round 4: "under an outer runner" is depth >= 1 (every runner child
  // carries it) or the explicit opt-in; children no longer inherit the opt-in.
  const isNested = nested ?? ((depth >= 1 || AGENT_BRIDGE_NESTED_RUNNER === "1") && !(env.AGENT_BRIDGE_TEST_TMP && env.AGENT_BRIDGE_TEST_TMP.trim()));
  // #113: this run's scratch folder — outside the repo tree — given to EVERY
  // child as TMPDIR/TMP/TEMP and removed when the run ends. The pre-run
  // snapshot (OS temp folder + per-run base) is taken BEFORE the child runs,
  // the same folders AFTER.
  const tmp = perRunTmpDir();
  const osTmp = fs.realpathSync(os.tmpdir());
  const baseDir = tmp.baseDir ?? null;
  // #113 round 3: a NESTED run under the #142 outer runner shares the outer
  // run's per-run folder as its TMPDIR (stripped by topLevelEnv in the suite's
  // own CLI tests, but not by every in-process caller). Its base is therefore
  // the OUTER run's space: never watch it, never remove it — only this run's
  // own folder is judged. The top-level run watches its own base and the OS
  // temp folder, and (round 3) the fallback base when the fallback fired.
  // #113 round 3: deduped by resolved path — on the fallback path the fallback
  // base IS the OS temp folder, and watching it twice double-counted every new
  // entry ("2 left behind" for one folder).
  const watchDirs = [];
  if (!isNested) {
    const seen = new Set();
    for (const d of [osTmp, ...(baseDir ? [baseDir] : []), ...tmp.fallbackDirs]) {
      let key = d;
      try { key = fs.realpathSync(d); } catch { /* keep the raw path */ }
      if (seen.has(key)) continue;
      seen.add(key);
      watchDirs.push([d, snapshotScratch(d)]);
    }
  }
  // #142 round 3 (the runaway of 2026-11-02): every child is marked as being
  // inside a test-runner tree (AGENT_BRIDGE_TEST_RUN=1). Any runner the suite
  // itself spawns sees that marker on entry and refuses to start a SECOND
  // full suite (~70 concurrent suites ran on the owner's machine on
  // 2026-11-02 when test/v142 imported scripts/test.mjs, which then delegated
  // here; since round 4 scripts/test.mjs never delegates). The opt-in for a
  // genuinely nested run is at the CLI entry point below.
  const opts = {
    cwd,
    shell: process.platform === "win32",
    env: { ...env, AGENT_BRIDGE_TEST_RUN: "1", AGENT_BRIDGE_TEST_DEPTH: String(depth + 1), AGENT_BRIDGE_TEST_TIMEOUT_MS: String(timeoutMs), AGENT_BRIDGE_REAL_TMPDIR: realTmpRoot(env), TMPDIR: tmp.dir, TMP: tmp.dir, TEMP: tmp.dir },
  };
  let r;
  let tempFailure = false;
  try {
    if (log) {
      r = spawnSync(npx, ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files], { ...opts, stdio: ["inherit", "pipe", "pipe"], encoding: "buffer" });
      const full = `${r.stdout?.toString() ?? ""}${r.stderr?.toString() ?? ""}`;
      try { fs.writeFileSync(log, full); } catch { /* the log is best-effort; the run's exit code is the gate */ }
      for (const line of summaryLines(full)) process.stdout.write(`${line}\n`);
    } else {
      r = spawnSync(npx, ["--yes", "tsx", "--test", `--test-timeout=${timeoutMs}`, ...files], { ...opts, stdio });
    }
  } finally {
    const left = [];
    // Pass or fail (#113): the run's scratch folder never outlives the run. Best
    // effort by design — cleanup must never mask a test failure with a throw.
    // #113 round 3: restoreWriteAndRemove — a read-only subfolder (a test's
    // chmod 0444) must not let the whole tree survive the run.
    restoreWriteAndRemove(tmp.dir);
    if (isNested) {
      // #113 round 2 (brief bb6d6dbe): a NESTED runner checks ONLY its own
      // per-run folder — after removal, it must be GONE (everything a child
      // wrote into its TMPDIR died with the folder). The global diff is
      // skipped: the outer run's folders (the same .abt base, the OS temp
      // folder) are in flight and not this run's to judge.
      if (fs.existsSync(tmp.dir)) left.push(`${tmp.dir} (still present after the run)`);
    } else {
      // #113 round 2: the top-level run also removes the .abt BASE when this
      // run's folder was its last entry (one empty `<pid>-1` was left behind on
      // the owner's machine: the folder was removed, the base was not).
      // #113 round 3: the FALLBACK base too (base "os-tmpdir": its per-run
      // folder's parent), and only through rmdir — non-empty means another
      // run or a leftover stays, which is not ours to delete.
      if (baseDir) {
        try { fs.rmdirSync(baseDir); } catch { /* not empty: another run or leftover stays */ }
      }
      // #113 round 3: the FALLBACK base (the OS temp root, or the isolated
      // parent a test injected) is never removed by the runner — only watched.
      // It existed before this run and is not ours to delete; the helper that
      // made an isolated parent removes it itself.
      // #113 follow-up (owner ruling): the verification step. New agent-bridge
      // scratch entries anywhere fail the run even when every test passed.
      for (const [dir, before] of watchDirs) {
        for (const name of snapshotScratch(dir)) {
          if (before.has(name)) continue;
          let size = -1;
          try { size = fs.statSync(path.join(dir, name)).size; } catch {}
          left.push(`${path.join(dir, name)}${size >= 0 ? ` (${size} bytes)` : ""}`);
        }
      }
    }
    if (left.length > 0) {
      tempFailure = true;
      process.stderr.write(`temp check: ${left.length} left behind:\n${left.join("\n")}\n`);
    } else {
      process.stdout.write("temp check: 0 left behind\n");
    }
  }
  const status = tempFailure ? 1 : r.status ?? 1;
  return { status, timeoutMs, tmpDir: tmp.dir, tmpBase: tmp.base, tempCheck: tempFailure ? "left-behind" : "clean" };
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
  process.exit(runTestFiles(files, { log }).status);
}
