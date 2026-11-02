// #113: test scratch filled the owner's disk (165 GB in os.tmpdir(), ENOSPC,
// 2026-11-01). Owner ruling the same day: every agent cleans up everything it
// creates. This guard pins the fix:
//   1. scripts/run-tests.mjs gives every run a per-run scratch folder OUTSIDE
//      the repo tree but INSIDE the workspace, SHORT enough for tsx's IPC
//      socket (<TMPDIR>/tsx-<uid>/<pid>.pipe, ~104-byte macOS limit), and
//      removes it when the run ends — pass or fail;
//   2. os.tmpdir() as seen by the runner's PARENT is unchanged by a run: the
//      fixture test below creates its temp folder, and the run must leave it
//      inside the (removed) per-run folder, never in the OS temp folder;
//   3. (#113 follow-up, owner ruling 2026-11-01: "The testing should have a
//      step that ensures temp files are removed once everything passes.") a
//      NEW agent-bridge scratch entry left behind FAILS the run with a
//      non-zero exit even when every test passed; a clean run prints
//      "temp check: 0 left behind" and exits 0.
//   4. (#113 round 2, brief bb6d6dbe): a NESTED runner (a runner started by a
//      test under an outer runner, marked by AGENT_BRIDGE_NESTED_RUNNER)
//      checks only its own per-run folder and skips the global diff; the
//      top-level run removes its per-run folder AND the .abt base when empty;
//      fixture tests run against an ISOLATED parent tmpdir, never the live
//      OS temp folder or the shared .abt base.
// Written first and seen failing against the pre-#113 code: the runner then
// left the fixture's mkdtemp folder behind in os.tmpdir() forever.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
// #113 round 3: mkdtempIn plants a TRACKED folder under a specific (short)
// parent — the real OS temp root — instead of the inherited TMPDIR.
import { mkdtempIn } from "./helpers/temp-dir.js";
import { runTestFiles, perRunTmpDir, restoreWriteAndRemove } from "../scripts/run-tests.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// #113 round 4 (lead run, 2026-11-02): the REAL OS temp folder, as the
// runner hands it down. Round 3 guessed it by deleting TMPDIR — but under
// the outer runner this process's os.tmpdir() IS the outer run's per-run
// folder (<workspace>/dev/.abt/<pid>-1, ~96 bytes on this machine), because
// TMPDIR is not the only input os.tmpdir() honours. Every "short" base
// mkdtemp'd there nested inside that deep path, overflowed the 100-byte tsx
// IPC socket budget with the 12-byte pipe tail, the code legitimately fell
// back, and four override-path assertions failed (lines 108, 131, 204, 239).
// Round 4: scripts/run-tests.mjs captures the real root BEFORE it overrides
// TMPDIR and passes it to every child as AGENT_BRIDGE_REAL_TMPDIR; this file
// builds its short bases there. NOT realpath'd: the socket path length is
// judged on the literal string handed to bind(2), and realpath adds
// /private on macOS for nothing. Every t113-* folder planted there is
// tracked and removed by the helper's after() hook, so the outer run's own
// left-behind check never sees it.
function osTempRoot(): string {
  const fromRunner = process.env.AGENT_BRIDGE_REAL_TMPDIR?.trim();
  if (fromRunner) return fromRunner;
  // Under the runner the real root MUST come from the env var — guessing
  // again (round 3's TMPDIR delete) only rediscovers the deep per-run
  // folder. Fail loudly, never skip silently: a missing root here means the
  // runner's contract is broken, and every short-base test below would fail
  // for the wrong reason again.
  if (process.env.AGENT_BRIDGE_TEST_RUN === "1") {
    assert.fail("NOT RUN: AGENT_BRIDGE_TEST_RUN is set but AGENT_BRIDGE_REAL_TMPDIR is not — the runner (scripts/run-tests.mjs) must pass the real OS temp root to every child before it overrides TMPDIR");
  }
  // Direct run (no runner): this process's os.tmpdir() with TMPDIR stripped
  // IS the real root.
  const saved = process.env.TMPDIR;
  delete process.env.TMPDIR;
  try {
    return os.tmpdir();
  } finally {
    if (saved !== undefined) process.env.TMPDIR = saved;
  }
}

// #113 round 3: a SHORT tracked base for runner children — short enough that
// the child's per-run folder (<base>/<pid>-<n>) never overflows the tsx
// socket budget, so the code path under test (honouring the override,
// removing the empty base, catching the escapee) is the one that really runs.
// The PREFIX must NOT match the runner's scratch prefixes (ab-/abt-/agent-bridge-/
// ab<digit>): these folders sit in the real OS temp folder for the lifetime of
// this file, and the OUTER runner watches that folder for new scratch — a
// t113- name is invisible to it (the folders are still tracked and removed by
// the helper's after() hook). Only the FIXTURE-planted escapee inside a base
// keeps an ab- name: it must be caught by the child runner's check.
const shortBase = (prefix: string) => mkdtempIn(osTempRoot(), `t113-${prefix}`);

// #113 round 2: the env for a CLI runner child that must behave as a
// TOP-LEVEL run. Under the #113 outer runner this test process inherits
// AGENT_BRIDGE_NESTED_RUNNER=1, AGENT_BRIDGE_TEST_RUN=1 (round 3: the runner
// marks every child) and a TMPDIR pointing at the outer run's per-run folder;
// a child that kept any of these would be refused by the round-3 guard, judge
// the outer run's in-flight folders (nested) or snapshot them as its "OS temp
// folder" (inherited TMPDIR). All three are stripped, so the child is a
// genuine top-level run with its own isolated AGENT_BRIDGE_TEST_TMP base.
function topLevelEnv(extra = {}) {
  const { AGENT_BRIDGE_NESTED_RUNNER, AGENT_BRIDGE_TEST_RUN, TMPDIR, TMP, TEMP, ...rest } = process.env;
  return { ...rest, ...extra };
}

test("perRunTmpDir: outside the repo tree, inside the workspace, short for tsx's IPC pipe, under the AGENT_BRIDGE_TEST_TMP override when set", () => {
  const { dir } = perRunTmpDir({ root, env: {} });
  assert.ok(fs.existsSync(dir), "the per-run folder is created");
  assert.ok(!dir.startsWith(root + path.sep), "the per-run folder is outside the repo tree (v062's repo sweep must not see it)");
  assert.ok(dir.startsWith(path.dirname(root) + path.sep), "the per-run folder is inside the workspace (the repo's parent folder)");
  // #113 round 3: the accurate tail beyond TMPDIR is /tsx-<uid>/ + <pid>.pipe
  // (12 characters at most) — the earlier blanket 20 rejected folders the
  // real budget accepts.
  const uid = (typeof process.getuid === "function" ? process.getuid() : 0).toString();
  assert.ok(dir.length + `/tsx-${uid}/`.length + 12 <= 100, `the worst-case tsx socket path inside ${dir} is 100 bytes or less`);
  // #113 round 2: remove ONLY this per-run folder. The base (<repo
  // parent>/.abt) is shared with the outer run when this file runs under the
  // runner — deleting it here would pull the outer run's per-run folder out
  // from under it (the earlier rmSync(path.dirname(dir)) did exactly that).
  fs.rmSync(dir, { recursive: true, force: true });
  // #113 round 3: the override base must be SHORT. A base under this worktree
  // (two levels deeper than the usual clone: dev/ab-wt-113) overflows the
  // tsx socket budget, the code then falls back to os.tmpdir() BY DESIGN, and
  // the override looks ignored — the round-3 failure. A short tracked base
  // under the real OS temp root is inside the budget, so the override really
  // is honoured.
  const base = shortBase("ab-ovr-");
  const { dir: overridden } = perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: base } });
  assert.ok(overridden.startsWith(base), `AGENT_BRIDGE_TEST_TMP is honoured when set (${overridden} vs ${base})`);
  fs.rmSync(overridden, { recursive: true, force: true });
});

test("#113 follow-up: a deliberately long root falls back to a short os.tmpdir() folder, still 100 bytes or less and removed", () => {
  // #113 round 2 (brief bb6d6dbe): the fallback is exercised against an
  // ISOLATED parent tmpdir, never the live OS temp folder. Under the #113
  // runner this test's own os.tmpdir() IS the outer run's per-run folder, and
  // the earlier version mkdtemp'd straight into it: the realpath the runner
  // hands out can differ from the raw path (macOS /var vs /private/var), the
  // fallback folder then failed the startsWith check (seen failing in
  // 0.26 ms), and the folder was planted in a folder not ours to judge. The
  // injected tmpdir is a tracked helper folder instead.
  // #113 round 3: the isolated parent is SHORT (under the real OS temp root).
  // Under the outer runner, mkdtemp's default parent is the outer run's
  // per-run folder — the fallback folder planted there overflowed the socket
  // budget and the test failed on its own length, not on the code under test
  // (the reported 0.4 ms failure).
  const parent = shortBase("lr-");
  const longRoot = path.join(parent, "ab-113-longroot-" + "x".repeat(120), "repo");
  const { dir, base } = perRunTmpDir({ root: longRoot, env: {}, tmpdir: () => parent });
  assert.equal(base, "os-tmpdir", "the long workspace base is not used");
  const uid = (typeof process.getuid === "function" ? process.getuid() : 0).toString();
  assert.ok(dir.length + `/tsx-${uid}/`.length + 12 <= 100, `the fallback's worst-case tsx socket path is 100 bytes or less (${dir})`);
  assert.ok(dir.startsWith(parent), "the fallback lives under the injected (isolated) tmpdir");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a run through the runner's real entry point removes its per-run folder and leaves os.tmpdir() unchanged (#113)", { timeout: 120000 }, () => {
  // #113 round 2: an ISOLATED parent for this test's own guard folder —
  // never the live OS temp folder (under the #113 runner this process's
  // os.tmpdir() IS the outer run's per-run folder, shared with sibling
  // tests). The tracked helper removes it in the after() hook.
  const parent = shortBase("guard-");
  const fixture = path.join(parent, "scratchy.test.ts");
  fs.writeFileSync(
    fixture,
    [
      'import { test } from "node:test";',
      'import * as fs from "node:fs";',
      'import * as os from "node:os";',
      'import * as path from "node:path";',
      'test("makes scratch and leaves it behind", () => {',
      "  fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), \"ab-113-fixture-\")), \"left.txt\"), \"scratch\");",
      "});",
    ].join("\n"),
  );
  // The parent's own view of its isolated folder, snapshotted before the run.
  const before = new Set(fs.readdirSync(parent));
  const r = runTestFiles([fixture], { timeoutMs: 60000, stdio: "pipe" });
  assert.equal(r.status, 0, `the fixture suite passed: ${JSON.stringify(r)}`);
  assert.equal(r.tempCheck, "clean", "the verification step found nothing left behind");
  // (a) the per-run folder is gone afterwards, pass or fail.
  assert.ok(r.tmpDir, "the runner reports the per-run folder it used");
  assert.ok(!fs.existsSync(r.tmpDir), `the per-run folder ${r.tmpDir} is removed when the run ends`);
  // (b) the fixture's own mkdtemp went into the child's TMPDIR (the per-run
  // folder, removed above), so nothing new may appear in the parent folder.
  const after = fs.readdirSync(parent).filter((n) => !before.has(n));
  assert.deepEqual(after, [], "the isolated parent folder is unchanged by the run (no new entries from the fixture)");
});

test("a FAILING run still removes its per-run folder (cleanup runs pass or fail)", { timeout: 120000 }, () => {
  const parent = shortBase("fail-");
  const fixture = path.join(parent, "failing.test.ts");
  fs.writeFileSync(fixture, 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("fails", () => { assert.fail("planned failure"); });\n');
  const r = runTestFiles([fixture], { timeoutMs: 60000, stdio: "pipe" });
  assert.notEqual(r.status, 0, "the fixture fails as planned");
  assert.ok(!fs.existsSync(r.tmpDir), "the per-run folder is removed even when the run fails");
});

// The real entry point (`npm run test:full` / node scripts/run-tests.mjs) goes through
// the same runTestFiles finally, so its per-run folder is covered above; this
// also keeps the runner honest when invoked the way the lead's gate runs it.
// #113 round 2: the child runs as a TOP-LEVEL run (nested marker and TMPDIR
// stripped, see topLevelEnv) against an ISOLATED base — never the shared
// <repo parent>/.abt, which the outer run is still using. The base must be
// REMOVED when the run's folder was its last entry (an empty `<pid>-1` base
// was left behind on the owner's machine before this).
test("the CLI entry point removes its per-run folder and the empty base too", { timeout: 120000 }, () => {
  // #113 round 3: BOTH folders under the SHORT real-OS-temp root. Under the
  // outer runner the inherited os.tmpdir() is the outer per-run folder (deep);
  // a base there overflowed the tsx socket budget, the child fell back to
  // os.tmpdir(), its per-run folder landed OUTSIDE the base, and the base was
  // never emptied nor removed — the round-3 failure this test exists to catch.
  const base = shortBase("ab-113-cli-base-");
  const runner = path.join(root, "scripts", "run-tests.mjs");
  const parent = shortBase("ab-113-cli-");
  const fixture = path.join(parent, "passing.test.ts");
  fs.writeFileSync(fixture, 'import { test } from "node:test";\ntest("passes", () => {});\n');
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    env: topLevelEnv({ AB_TEST_FILES: fixture, AGENT_BRIDGE_TEST_TMP: base }),
  });
  assert.equal(r.status, 0, `runner exit 0, stdout: ${r.stdout?.slice(-500)} stderr: ${r.stderr?.slice(-500)}`);
  assert.match(r.stdout ?? "", /temp check: 0 left behind/, "the CLI run prints the verification result line");
  assert.ok(!fs.existsSync(base), `the isolated base ${base} is removed when the run's folder was its last entry`);
});

// #113 follow-up (owner ruling, 2026-11-01): the verification step. A fixture
// that leaves a scratch folder OUTSIDE its per-run TMPDIR (here: a sibling of
// the per-run folder inside the run's own isolated base, planted through an
// absolute path passed by env) makes a TOP-LEVEL runner exit non-zero with
// the "left behind" line, even though every test passed. The child runs
// de-nested (topLevelEnv) against the isolated base, so the only folders it
// judges are its own.
test("a fixture leaving scratch OUTSIDE the per-run TMPDIR fails the run with the left-behind line", { timeout: 120000 }, () => {
  // #113 round 3: short bases (see the CLI test above) — the child must take
  // the override path, not the socket-budget fallback, or the escapee planted
  // in the base is never watched and the run wrongly passes.
  const base = shortBase("ab-113-escape-base-");
  const parent = shortBase("ab-113-escape-");
  const fixture = path.join(parent, "escapee.test.ts");
  fs.writeFileSync(
    fixture,
    [
      'import { test } from "node:test";',
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      'const base = process.env.AB113_ESCAPE_BASE!;',
      'test("passes but leaves scratch behind next to the per-run folder", () => {',
      '  fs.mkdirSync(path.join(base, "ab-113-escapee-" + process.pid), { recursive: true });',
      "});",
    ].join("\n"),
  );
  const runner = path.join(root, "scripts", "run-tests.mjs");
  const r = spawnSync(process.execPath, [runner, fixture], {
    cwd: root,
    encoding: "utf8",
    env: topLevelEnv({ AB_TEST_FILES: fixture, AB113_ESCAPE_BASE: base, AGENT_BRIDGE_TEST_TMP: base }),
  });
  assert.notEqual(r.status, 0, `the run FAILS even though the test itself passed (stdout: ${r.stdout?.slice(-300)})`);
  assert.match(r.stderr ?? "", /temp check: 1 left behind/, "the left-behind line names the count");
  assert.match(r.stderr ?? "", /ab-113-escapee-/, "the left-behind line names the entry");
  // The escapee itself is cleaned up by THIS test (the runner only reports
  // NEW entries; it cannot delete what a badly-behaved test planted outside
  // its own per-run folder — reporting is the contract here).
  for (const name of fs.readdirSync(base)) {
    if (name.startsWith("ab-113-escapee-")) fs.rmSync(path.join(base, name), { recursive: true, force: true });
  }
});

// #113 round 2 (brief bb6d6dbe): the NESTED contract. A runner invoked by a
// test under an outer runner (the in-process runTestFiles call below, which
// under the #113 runner inherits AGENT_BRIDGE_TEST_DEPTH=1 — #142 round 4: no
// longer AGENT_BRIDGE_NESTED_RUNNER, which children do not inherit) checks ONLY
// its own per-run folder and skips the global diff. A scratch folder planted
// in the OUTER run's space (this test's own TMPDIR, i.e. the outer per-run
// folder under the runner) must NOT fail the nested run — it is not the
// nested run's to judge — while the nested run's own per-run folder is still
// removed. Before round 2 the nested runner ran the global diff and failed on
// the outer run's in-flight entries.
test("a NESTED runner checks only its own per-run folder: outer-run scratch does not fail it, its own folder is removed", { timeout: 120000 }, () => {
  const parent = shortBase("ab-113-nested-");
  const fixture = path.join(parent, "nested.test.ts");
  fs.writeFileSync(fixture, 'import { test } from "node:test";\ntest("passes", () => {});\n');
  // Scratch that belongs to the OUTER run's space: this process's own TMPDIR
  // (under the runner, the outer per-run folder; on a direct run, the OS temp
  // folder — removed by the sweep below either way).
  const outerTmp = fs.realpathSync(process.env.TMPDIR || os.tmpdir());
  const outerScratch = path.join(outerTmp, `ab-113-outer-${process.pid}`);
  fs.mkdirSync(outerScratch, { recursive: true });
  try {
    const r = runTestFiles([fixture], { timeoutMs: 60000, stdio: "pipe" });
    assert.equal(r.status, 0, `the nested run passes despite outer-run scratch: ${JSON.stringify(r)}`);
    assert.equal(r.tempCheck, "clean", "the nested run's own check is clean");
    assert.ok(!fs.existsSync(r.tmpDir), "the nested run's own per-run folder is removed");
  } finally {
    fs.rmSync(outerScratch, { recursive: true, force: true });
  }
});

// #142 round 4 (review, LOW): restoreWriteAndRemove restores u+w on every
// entry before removing the folder. statSync/chmodSync FOLLOW symlinks, so a
// symlink inside the folder pointing at a read-only file OUTSIDE it made the
// cleanup chmod that outside file writable. Symlinks are now skipped (lstat):
// removing the folder removes the link, never touching its target.
test("restoreWriteAndRemove never follows a symlink: a read-only file outside the folder keeps its mode", { skip: process.platform === "win32" ? "symlinks need privileges on Windows" : false }, () => {
  const parent = shortBase("ab-113-symlink-");
  const outside = path.join(parent, "outside.txt");
  fs.writeFileSync(outside, "read-only target");
  fs.chmodSync(outside, 0o444);
  const doomed = path.join(parent, "doomed");
  fs.mkdirSync(path.join(doomed, "sub"), { recursive: true });
  fs.symlinkSync(outside, path.join(doomed, "sub", "link-to-outside"));
  fs.symlinkSync(outside, path.join(doomed, "top-link"));
  try {
    restoreWriteAndRemove(doomed);
    assert.ok(!fs.existsSync(doomed), "the folder is removed");
    assert.ok(fs.existsSync(outside), "the link's target survives");
    assert.equal(fs.statSync(outside).mode & 0o777, 0o444, "the target's mode is unchanged");
  } finally {
    fs.chmodSync(outside, 0o644);
  }
});
