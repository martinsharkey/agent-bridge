// The one process-tree kill shared by the updater (extension/updater.js, #54)
// and the test runner (scripts/run-tests.mjs, v0.7.7 round 8). It lives in
// extension/ because the VSIX packs every file there (no .vscodeignore, no
// "files" list in extension/package.json) and the runner, in the same clone,
// imports it from ../extension/.
//
// - Windows: the vendor's own tree kill, taskkill
//   (https://learn.microsoft.com/windows-server/administration/windows-commands/taskkill,
//   read 2026-11-02): "/t Ends the specified process and any child processes
//   started by it"; "/f Specifies that processes be forcefully ended". Node's
//   subprocess.kill stops only the shell a `shell: true` child runs in
//   (corpora/vendor/nodejs/child_process.md:1730). /F is always forceful, so
//   `signal` does not apply there.
// - POSIX: `signal` (default SIGTERM) to the child's process group (-pid; the
//   child must have been spawned `detached`, which makes it a group leader),
//   else to the child alone.
//
// - Never a pid that may now belong to someone else: a child that has already
//   exited may have had its pid (and group id) reused, so it is not signalled
//   unless the caller has just checked its group is still alive
//   (`groupChecked`). A pid that is not a positive integer is refused — pid 0
//   would signal the caller's own group.
//
// Returns true when a kill was sent, false otherwise; never throws.
"use strict";

const { execFileSync } = require("node:child_process");

function killTree(child, { platform = process.platform, signal = "SIGTERM", groupChecked = false, exec = (cmd, args) => execFileSync(cmd, args, { stdio: "ignore" }) } = {}) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return false;
  if (!groupChecked && (child.exitCode != null || child.signalCode != null)) return false;
  try {
    if (platform === "win32") {
      // A non-zero exit (already-gone pid) is a best-effort miss, not a throw.
      try { exec("taskkill", ["/PID", String(child.pid), "/T", "/F"]); return true; } catch { return false; }
    }
    try { process.kill(-child.pid, signal); return true; } catch {}
    try { child.kill(signal); return true; } catch {}
  } catch {}
  return false;
}

exports.killTree = killTree;
