// #113: test scratch filled the owner's disk (165 GB in os.tmpdir(), ENOSPC,
// 2026-11-01). Owner ruling the same day: every agent cleans up everything it
// creates. This guard pins the fix:
//   1. scripts/run-tests.mjs gives every run a per-run scratch folder INSIDE
//      the workspace (v0.7.7: <repo root>/tmp/abt/<n>, git-ignored, or under
//      AGENT_BRIDGE_TEST_TMP), SHORT enough for tsx's IPC pipe
//      (<TMPDIR>/tsx-<euid>/<pid>.pipe; 103 bytes on macOS), and removes it
//      when the run ends — pass or fail;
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
// v0.7.7: shortDir plants a TRACKED short folder inside the runner's base
// (never the system temp folder), so a child runner given it as its own base
// still fits tsx's pipe budget.
import { shortDir } from "./helpers/temp-dir.js";
import { runTestFiles, perRunTmpDir, restoreWriteAndRemove, testTmpBase, tsxPipeBudget } from "../scripts/run-tests.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// v0.7.7 (owner ruling 2026-11-01: scratch never goes to the system temp
// folder): rounds 3-4 built these short bases under the real OS temp root.
// They are now tracked short folders inside the runner's own base
// (<repo root>/tmp/abt/<tag><k>, see test/helpers/temp-dir.ts shortDir).
// The tags are not scratch-named, and every one is removed by the helper's
// after() hook; the outer run judges every new entry in its base, so a leak
// would fail the outer run.
const shortBase = (tag: string) => shortDir(tag);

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

test("perRunTmpDir: inside the workspace under the runner's base, git-ignored tmp/, short for tsx's IPC pipe, under the AGENT_BRIDGE_TEST_TMP override when set", () => {
  const { dir } = perRunTmpDir({ root, env: {} });
  assert.ok(fs.existsSync(dir), "the per-run folder is created");
  assert.ok(dir.startsWith(path.join(root, "tmp") + path.sep), "v0.7.7: the per-run folder is inside the repo's git-ignored tmp/, never the repo's parent");
  assert.ok(tsxPipeBudget(dir).ok, `the worst-case tsx pipe path inside ${dir} fits the platform limit`);
  // #113 round 2: remove ONLY this per-run folder — the base is shared with
  // the outer run when this file runs under the runner.
  fs.rmSync(dir, { recursive: true, force: true });
  const base = shortBase("ovr");
  const { dir: overridden } = perRunTmpDir({ root, env: { AGENT_BRIDGE_TEST_TMP: base } });
  assert.ok(overridden.startsWith(base), `AGENT_BRIDGE_TEST_TMP is honoured when set (${overridden} vs ${base})`);
  fs.rmSync(overridden, { recursive: true, force: true });
});

// v0.7.7: the round-3 fallback to a short OS-temp folder is gone (owner
// ruling 2026-11-01: scratch never goes to the system temp folder). A
// deliberately long root now throws the one-line refusal naming
// AGENT_BRIDGE_TEST_TMP and creates nothing (test/v077-runner-scratch.test.ts
// covers the CLI side).
test("a deliberately long root refuses, naming AGENT_BRIDGE_TEST_TMP, with no fallback and nothing created", () => {
  const parent = shortBase("lr");
  const longRoot = path.join(parent, "x".repeat(120), "repo");
  assert.throws(() => perRunTmpDir({ root: longRoot, env: {} }), /AGENT_BRIDGE_TEST_TMP/);
  assert.equal(testTmpBase({ root: longRoot, env: {} }), path.join(longRoot, "tmp", "abt"));
  assert.deepEqual(fs.readdirSync(parent), [], "nothing was created");
});

test("a run through the runner's real entry point removes its per-run folder and leaves os.tmpdir() unchanged (#113)", { timeout: 120000 }, () => {
  // #113 round 2: an ISOLATED parent for this test's own guard folder —
  // never the live OS temp folder (under the #113 runner this process's
  // os.tmpdir() IS the outer run's per-run folder, shared with sibling
  // tests). The tracked helper removes it in the after() hook.
  const parent = shortBase("g");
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
  const parent = shortBase("f");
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
// stripped, see topLevelEnv) against an ISOLATED base — never the outer run's
// base, which the outer run is still using (and has locked). The base must be
// REMOVED when the run's folder was its last entry (an empty `<pid>-1` base
// was left behind on the owner's machine before this).
test("the CLI entry point removes its per-run folder and the empty base too", { timeout: 120000 }, () => {
  // #113 round 3 / v0.7.7: BOTH folders SHORT (shortDir). Under the outer
  // runner the inherited os.tmpdir() is the outer per-run folder (deep); a
  // base there would not fit tsx's pipe and the child would refuse.
  const base = shortBase("cb");
  const runner = path.join(root, "scripts", "run-tests.mjs");
  const parent = shortBase("cf");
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
  // #113 round 3: short bases (see the CLI test above), so the child really
  // runs over its own base and judges the escapee planted there.
  const base = shortBase("eb");
  const parent = shortBase("ef");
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
  const parent = shortBase("n");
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
  const parent = shortBase("s");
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
