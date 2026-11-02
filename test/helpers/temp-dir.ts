// #113 (owner ruling, 2026-11-01: "have them clean up their own from now on as
// a rule"): every temp folder a test makes is tracked and removed when the
// test file's run ends, pass or fail. Tests import mkdtemp() here instead of
// calling fs.mkdtempSync(path.join(os.tmpdir(), ...)) directly; the after()
// hook registered below sweeps everything the file made, so no test can forget.
// The runner (scripts/run-tests.mjs) additionally gives every run its own
// TMPDIR outside the repo tree and removes it at the end — this hook is the
// per-test half of the same rule.
//
// #113 round 3: two additions.
//   - mkdtempIn(parent, prefix): a tracked mkdtemp under a caller-chosen
//     parent (the real OS temp root), because under the outer runner this
//     process's os.tmpdir() is the outer run's per-run folder — a deep path
//     that overflows the 100-byte tsx IPC socket budget, so a fixture base
//     planted there silently changed which code path ran.
//   - restoreWriteAndRemove (from scripts/run-tests.mjs): cleanup chmods
//     every tracked folder's tree back to u+w before rmSync, so a test that
//     leaves a subfolder read-only (fs.chmodSync 0o444) cannot let its whole
//     scratch tree survive the run.
import { after } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { restoreWriteAndRemove } from "../../scripts/run-tests.mjs";

const made: string[] = [];

/** A tracked fs.mkdtempSync: the folder is removed by this file's after() hook. */
export function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * #113 round 3: a tracked fs.mkdtempSync under a caller-chosen parent — the
 * real OS temp root when the inherited TMPDIR is a deep per-run folder.
 */
export function mkdtempIn(parent: string, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  made.push(dir);
  return dir;
}

/** Removes every tracked folder, newest first. Registered as a root after() on import. */
export function removeTrackedTempDirs(): void {
  for (const dir of made.reverse()) {
    try {
      // #113 round 3: restore write permission first — a read-only subfolder
      // (a test's chmod 0444) made rmSync fail with EPERM and leak the tree.
      restoreWriteAndRemove(dir);
    } catch {
      // Best effort: cleanup must never fail an otherwise passing test run.
    }
  }
  made.length = 0;
}

after(removeTrackedTempDirs);
