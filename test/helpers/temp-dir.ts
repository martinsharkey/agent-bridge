// #113 (owner ruling, 2026-11-01: "have them clean up their own from now on as
// a rule"): every temp folder a test makes is tracked and removed when the
// test file's run ends, pass or fail. Tests import mkdtemp() here instead of
// calling fs.mkdtempSync(path.join(os.tmpdir(), ...)) directly; the after()
// hook registered below sweeps everything the file made, so no test can forget.
// The runner (scripts/run-tests.mjs) additionally gives every run its own
// TMPDIR inside the workspace (v0.7.7: <repo root>/tmp/abt/<n>) and removes it
// at the end — this hook is the per-test half of the same rule.
//
//   - v0.7.7: shortDir(tag) replaces round 3's mkdtempIn (a tracked folder
//     under the real OS temp root — scratch never goes there now): a tracked
//     SHORT folder claimed inside the runner's base (<repo root>/tmp/abt or
//     AGENT_BRIDGE_TEST_TMP), for a test that gives a child runner its own
//     base — <base>/<tag><k>/<n> still fits tsx's IPC pipe.
//   - #113 round 3: restoreWriteAndRemove (from scripts/run-tests.mjs): cleanup chmods
//     every tracked folder's tree back to u+w before rmSync, so a test that
//     leaves a subfolder read-only (fs.chmodSync 0o444) cannot let its whole
//     scratch tree survive the run.
import { after } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { restoreWriteAndRemove, testTmpBase } from "../../scripts/run-tests.mjs";

const made: string[] = [];

/** A tracked fs.mkdtempSync: the folder is removed by this file's after() hook. */
export function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * v0.7.7: a tracked folder <runner base>/<tag><k>, the first free k claimed
 * with an exclusive mkdir (EEXIST: try the next) so names stay short.
 */
export function shortDir(tag: string): string {
  const base = testTmpBase();
  fs.mkdirSync(base, { recursive: true });
  for (let k = 1; ; k++) {
    const dir = path.join(base, `${tag}${k}`);
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
    made.push(dir);
    return dir;
  }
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
