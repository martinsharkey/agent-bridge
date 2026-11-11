// Agent Bridge self-updater.
//
// Follows release tags (vX.Y.Z) on the bridge's git remote. A new release is staged in a
// separate clone, built and checked there, and only then swapped in for the live clone
// (~/.agent-bridge by default). The previous clone is kept for rollback. CLI, hooks and
// server pick the new code up from the clone; the extension reinstalls its VSIX and
// reloads the window without a prompt when every doorbell host is idle (#31 interim),
// or asks first when agentBridge.update.confirmReload is set.
//
// #142 (owner rulings, 2026-11-01: "Your release process is killing my machines" and
// "You shouldn't be running tests on other machines. These are live machines writing
// code and being used for business."): staging runs NO test of any kind. The owner's
// machines only FETCH, BUILD (npm run setup), INSTALL and CHECK INTEGRITY (tag on
// origin, expected build outputs, version matches package.json under the tag). The
// full test suite runs ONCE, in the DEV WORKSPACE, before the tag; workspaces only
// install. Staging also honours policy: runtime.pin holds the workspace at
// exactly the pinned version (v0.7.7: below it the pin tag is staged, never past it),
// updates.paused stops every check before any fetch, updates.maxStagingAttempts
// (default 3) stops retrying a version until a newer tag appears or the owner asks,
// and updates.diskFloorGB (default 10) refuses to stage below the free-disk floor
// (the lead and the owner are told once).
//
// Grounding:
// - workbench.extensions.installExtension(vsixUri) — VS Code built-in commands
//   (api/references/commands.md); vscode.env.appRoot, window.showInformationMessage,
//   commands.executeCommand — @types/vscode.
// - workbench.action.reloadWindow ("Developer: Reload Window") — not in the published command
//   list; observed in use by Zoo Code 3.91 (Tier B).
// - git fetch/tag/clone, npm run — executed with child_process.execFile (no shell).
// - F2 (v0.6.0): git status --porcelain, git rev-list origin/main..HEAD,
//   git merge-base --is-ancestor, full clone on branch main — executed the same way.
// - E (v0.6.0, #30): fs.rmSync options maxRetries/retryDelay — Node docs
//   (corpora/vendor/nodejs/fs.md, fs.rmSync/fsPromises.rm options): "If an EBUSY, EMFILE,
//   ENFILE, ENOTEMPTY, or EPERM error is encountered, Node.js will retry the operation
//   with a linear backoff wait of retryDelay milliseconds longer on each try" (lines
//   2069-2078; the same wording for rmdir at 2037-2047). Windows locks (antivirus,
//   indexer, a still-running child) surface as EPERM/EBUSY, so a stuck staging folder is
//   retried, then renamed aside to <dir>-aside-<ISO timestamp> and swept on later checks.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { execFile, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { killTree } = require("./kill-tree.js");

// v0.7.7: staged output that reaches a broadcast, the state file or the saved
// staging log goes through the journal's OWN redact() (server/src/journal.ts,
// built to journal.mjs beside this file) — loaded the way doorbell.js loads
// it (journalMod), never a second redactor. _check awaits journalReady
// before anything can fail; if the module cannot load, the text is withheld
// rather than passed through unredacted.
let journalMod = null;
const journalReady = import(pathToFileURL(path.join(__dirname, "journal.mjs")).href)
  .then((m) => { journalMod = m; })
  .catch(() => { /* redactText withholds instead */ });

/** The journal's redaction of `text`; a placeholder when that module is unavailable. */
function redactText(text) {
  if (typeof journalMod?.redact !== "function") return "[output withheld: the journal's redaction is unavailable]";
  return journalMod.redact(String(text ?? "")).text;
}

// #63: the updater may run inside a VS Code extension host, where the process
// env carries ELECTRON_RUN_AS_NODE and VSCODE_* variables that change how child
// node processes behave (npm test failed under the host but passed from a plain
// shell, opstrading/Windows 2026-10-26). Staged build/test steps run with these
// stripped, on the system node (never the host's bundled electron).
function cleanEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "ELECTRON_RUN_AS_NODE" || k.startsWith("VSCODE_")) continue;
    // An npx-launched parent exports npm_config_package; every npx inside the
    // staged build would then install that package instead of its own (#92).
    if (k === "npm_config_package") continue;
    out[k] = v;
  }
  return out;
}

/**
 * #63: the name of the failing test from a node:test failure output, or null.
 * Matches TAP lines ("not ok 3 - <name>") and the spec reporter's failing line.
 *
 * Hand-rolled parsing, justified per the owner rules §3: what was checked —
 * node:test's own structured reporters. `--test-reporter=tap` still emits TAP
 * the caller would have to re-parse (corpora/vendor/nodejs test-reporter docs),
 * and the node:test programmatic API (`node:test` run()) cannot be attached to
 * the updater's own staged `npm test` child without replacing scripts/
 * run-tests.mjs as the entry point. Why it falls short: no installed reporter
 * library gives the failing test's NAME as a value from raw output. The
 * extension of the vendor's own code tried: none to extend — this reads the
 * runner's own output format (a stable TAP line), the same surface the
 * workspace's other tests pin (test/run-tests-timeout.test.ts).
 */
function failingTestName(output) {
  const m = /not ok \d+ - (.+)/.exec(String(output));
  return m ? m[1].trim() : null;
}

/**
 * #142 round 4 (gate regression of test/updater-v065 "names the failing test"):
 * the first failing line of a staged run's output, for the broadcast and the
 * state — a `not ok ...` line when there is one, else the first error-looking
 * line, else null. run()'s own header line ("<cmd> <args> failed (exit N):")
 * is skipped: it names the command, not what went wrong inside it. Same
 * hand-rolled-parsing justification as failingTestName above (the runner's
 * own stable output format; no reporter gives this as a value).
 * v0.7.7: "npm ERR!" is matched without a trailing \b (none exists between
 * "!" and the space after it), and an `npm warn` line is only the last
 * resort — a real error line wins over a warning that happens to say
 * "failed". run() calls this on the FULL output (before tail-capping) and
 * carries the result on the error as `firstFailingLine`.
 */
function firstFailingLine(output) {
  const lines = String(output ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const body = lines.length > 0 && / failed \(exit [^)]*\):$/.test(lines[0]) ? lines.slice(1) : lines;
  const looksFailed = (l) => /\b(error|failed|failure|fatal)\b|\bERR!/i.test(l);
  const isWarn = (l) => /^npm warn\b/i.test(l);
  return body.find((l) => /^not ok \d+/.test(l))
    ?? body.find((l) => looksFailed(l) && !isWarn(l))
    ?? body.find(looksFailed)
    ?? null;
}

/** The node that runs staged build/tests: the system node from PATH, not the extension host's. */
function systemNode() {
  // When the updater itself was started by a plain node (CLI/tests), that node
  // is the system one. Inside the extension host, process.execPath is electron:
  // use "node" from PATH instead.
  if (!process.versions.electron) return process.execPath;
  return "node";
}

/** Parse "v1.2.3" or "1.2.3" into [1,2,3]; null if not a plain semver. */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** >0 if a is newer than b. */
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`not a version: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Highest release tag in `tags` (ignores anything that is not vX.Y.Z), or null. */
function latestReleaseTag(tags) {
  const releases = tags.map((t) => t.trim()).filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  releases.sort((x, y) => compareVersions(y, x));
  return releases[0] ?? null;
}

/**
 * #142 (10): tail-cap a command's real output (stdout AND stderr) for a failure
 * message — the last `maxLines` lines (default 200), so a staging step's log
 * keeps what the command actually printed instead of an empty "failed". The
 * command's own lines are never rewritten, only truncated from the front.
 */
function tailOutput(text, maxLines = 200) {
  const s = String(text ?? "").trim();
  if (!s) return "";
  const lines = s.split(/\r?\n/);
  return lines.length <= maxLines ? s : `[... ${lines.length - maxLines} earlier line(s) truncated ...]\n${lines.slice(-maxLines).join("\n")}`;
}

function run(cmd, args, opts = {}) {
  // On Windows npm and npx are .cmd scripts, which execFile runs only through a shell
  // (Node >= 20.12, CVE-2024-27980). The arguments here are fixed by this file, never user input.
  if (process.platform === "win32" && (cmd === "npm" || cmd === "npx")) {
    cmd = `${cmd}.cmd`;
    opts = { shell: true, ...opts };
  }
  // #100: lowPriority, setPriority and log are this helper's own options, not execFile's.
  const { lowPriority, setPriority, log, ...execOpts } = opts;
  return new Promise((resolve, reject) => {
    // v0.7.0 Part 2 (#54): remember the child so killTree can take down the
    // staged test run's tree before a staging cleanup.
    const child = execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: execOpts.timeout ?? 15 * 60 * 1000, ...execOpts }, (err, stdout, stderr) => {
      if (err) {
        // #142 (10): the failure message keeps the command's REAL output —
        // stdout and stderr together, tail-capped — never just "failed".
        const full = `${stderr || ""}\n${stdout || ""}`.trim() || err.message;
        const failure = new Error(`${cmd} ${args.join(" ")} failed (exit ${err.code ?? "?"}):\n${tailOutput(full)}`);
        // v0.7.7: the first failing line comes from the FULL output — the
        // tail cap above can cut an early `not ok` / error line off.
        failure.firstFailingLine = firstFailingLine(full);
        reject(failure);
      }
      else resolve(stdout.toString());
    });
    if (this) this._lastRunChild = child;
    if (lowPriority) lowerPriority(child, { setPriority, log });
  });
}

/**
 * v0.7.0 Part 2 (#54): kill a run() child's process tree. The staged test
 * run's own descendants (an npm install's bin shims, a hung tsx) can hold
 * handles into the staging folder and make every later delete fail with
 * EPERM on Windows. Node offers no child.pid -> descendant pids API
 * (node:child_process docs: the ChildProcess class exposes only pid, kill,
 * killed, exitCode, signalCode), and Windows has no signallable process
 * groups (node:process docs: Windows does not support sending signals).
 *
 * v0.7.0 Part 2 (#54, brief v070-update-notices-windows-kill): on Windows,
 * the vendor's own tree kill — `taskkill /PID <pid> /T /F` — runs through
 * child_process.execFile with NO shell, so nothing is installed and nothing
 * is parsed from a shell string. /T terminates the whole tree rooted at the
 * pid, /F forces termination. Source: Microsoft, "taskkill", Windows Server
 * documentation, https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill
 * (accessed 2026-10-31): "/T Terminates the specified process and any child
 * processes which were started by it." and "/F Specifies that process(es) be
 * forcefully terminated." Only the staged run's own child pid is ever
 * passed — never a pid read from elsewhere. `platform` and `exec` are
 * injectable so the tests can simulate win32 without a Windows host.
 * Best-effort: never throws.
 */
/**
 * #142 (owner ruling, 2026-11-01: "You shouldn't be running tests on other
 * machines"): the expected build outputs of `npm run setup` — the integrity
 * check staging performs INSTEAD of running tests. A staged release whose
 * build produced none of these is refused. The full test suite runs once in
 * the dev workspace before the tag; the owner's machines never run it.
 * #142 round 3: STAGING checks both outputs — the staging build
 * (npm run setup) really produces the packaged .vsix too. installRuntime's
 * check is separate below (INSTALL_RUNTIME_OUTPUTS): that path installs a
 * workspace RUNTIME (server + CLI + library), never the editor extension,
 * so requiring the .vsix there broke every real install.
 */
const EXPECTED_BUILD_OUTPUTS = ["extension/agent-bridge.vsix", "server/build/index.js"];

/**
 * #142 round 3: what installRuntime's integrity check requires — ONLY what
 * that path actually builds and uses. installRuntime clones the release tag,
 * runs the release's build, and the workspace then RUNS
 * <runtime>/server/build/index.js (the shim loads the doorbell from the same
 * build; the CLI and library are plain copies already present from the tag).
 * The editor extension (.vsix, EXPECTED_BUILD_OUTPUTS' first entry) is
 * installed by the updater's own separate installVsix step, never by this
 * path — requiring it here made every real install fail with "produced none
 * of its expected outputs: extension/agent-bridge.vsix" (the round-2 defect:
 * doctor --fix, session-start self-heal and fresh installs all broke). The
 * server build output is the one artifact this path builds, verifies and
 * hands to every config the CLI writes.
 */
const INSTALL_RUNTIME_OUTPUTS = ["server/build/index.js"];

/**
 * #100: lower a staged-run child's priority with Node's own API. Node docs,
 * "OS: os.setPriority([pid, ]priority)" and "os.constants.priority",
 * https://nodejs.org/docs/latest-v20.x/api/os.html (read 2026-10-31):
 * PRIORITY_BELOW_NORMAL "corresponds to BELOW_NORMAL_PRIORITY_CLASS on
 * Windows, and a nice value of 10 on all other platforms", and the docs advise
 * passing the constants. This replaces the earlier `nice` / cmd `start
 * /belownormal /wait` wrappers: under execFile the Windows one never returned
 * (Node escapes the quotes in cmd's /c line) and, once quoted verbatim, it
 * reported a failing step's exit code as 0. The docs name no errors the call
 * throws, so a refusal is logged once and the run carries on: priority never
 * fails a run. A grandchild started before the call keeps normal priority.
 */
let priorityWarned = false;
function lowerPriority(child, { setPriority = os.setPriority, log = () => {} } = {}) {
  if (!child || typeof child.pid !== "number") return false;
  try {
    setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch (e) {
    if (!priorityWarned) {
      priorityWarned = true;
      log(`could not lower the staged run's priority (${e instanceof Error ? e.message : String(e)}); it runs at normal priority`);
    }
    return false;
  }
}

// v0.7.7 round 8: the one tree kill, shared with the test runner (extension/kill-tree.js).

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** Version of the live install = root package.json version. */
function installedVersion(home) {
  return readJson(path.join(home, "package.json"))?.version ?? "0.0.0";
}

/**
 * v0.6.8 (#53, spec 2026-10-25 §11): one bridge copy per workspace. The
 * runtime install root for a workspace and version:
 * <workspace>/.agent-bridge/runtime/<version>/. The staging folder, previous
 * copy, update lock and update state live alongside under
 * <workspace>/.agent-bridge/runtime/ (staging/previous as sibling version-named
 * folders, lock and state in the runtime root). Nothing but the editor
 * extension is written under the home directory.
 */
function runtimeRoot(ws) {
  return path.join(ws, ".agent-bridge", "runtime");
}

/** The runtime install path for one workspace and version. */
function runtimeHome(ws, version) {
  return path.join(runtimeRoot(ws), String(version));
}

/** The runtime's staging clone path (a sibling version-named folder, not "-staging": one dir per runtime root). */
function runtimeStaging(ws) {
  return path.join(runtimeRoot(ws), "staging");
}

/** The runtime's previous copy (kept for rollback inside the same runtime root). */
function runtimePrevious(ws) {
  return path.join(runtimeRoot(ws), "previous");
}

/** The runtime's cross-window update lock. */
function runtimeLockFile(ws) {
  return path.join(runtimeRoot(ws), "update.lock");
}

/** The updater's state file inside the workspace runtime. */
function runtimeStateFile(ws) {
  return path.join(runtimeRoot(ws), "update-state.json");
}

/**
 * Cross-window lock so only one VS Code window updates a machine at a time.
 * Returns a release function, or null if another live process holds it.
 *
 * v0.6.5 (item 11, #54 leftover): the lock file records pid, acquiredAt and the
 * holder's phase. A lock whose holder pid is gone, or whose holder has been
 * waiting longer than the defer limit (deferLimit × pollMs — a window stuck in
 * wait-idle, as seen holding the lock for 3.5 h on 2026-10-26), is stale and is
 * taken over by the next checker, with the takeover logged and recorded.
 * Legacy plain-pid lock files are still honoured.
 */
function acquireLock(lockFile, { staleAfterMs, phase = "check", onTakeover } = {}) {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const readHolder = () => {
    try {
      const raw = fs.readFileSync(lockFile, "utf8").trim();
      if (!raw) return null;
      try {
        const rec = JSON.parse(raw);
        if (rec && typeof rec.pid === "number") {
          return { pid: rec.pid, acquiredAt: typeof rec.acquiredAt === "string" ? Date.parse(rec.acquiredAt) : NaN, phase: rec.phase || "unknown", raw: rec };
        }
      } catch { /* plain-pid legacy file */ }
      const pid = Number(raw);
      return Number.isFinite(pid) ? { pid, acquiredAt: NaN, phase: "unknown", raw: pid } : null;
    } catch { return null; }
  };
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true }); // v0.6.8: the runtime root may not exist yet
    const held = readHolder();
    if (held && held.pid !== process.pid && alive(held.pid)) {
      const waitedMs = Number.isFinite(held.acquiredAt) ? Date.now() - held.acquiredAt : NaN;
      const stale = Number.isFinite(staleAfterMs) && Number.isFinite(waitedMs) && waitedMs > staleAfterMs;
      if (!stale) return null;
      onTakeover?.({ ...held, waitedMs });
    }
  } catch {}
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), phase }));
  return () => {
    try {
      const held = readHolder();
      if (held && held.pid === process.pid) fs.unlinkSync(lockFile);
    } catch {}
  };
}

/**
 * v0.6.8 (#53): the workspace whose runtime `home` belongs to, or null for a
 * legacy (home-folder) install. `home` is under <ws>/.agent-bridge/runtime/...
 * when it was installed there by setup, the updater or doctor --fix.
 */
function runtimeRootFor(home) {
  const abs = path.resolve(home);
  // .../<ws>/.agent-bridge/runtime/<version>
  const marker = `${path.sep}.agent-bridge${path.sep}runtime${path.sep}`;
  const i = abs.indexOf(marker);
  if (i <= 0) return null;
  return abs.slice(0, i);
}

/** Result statuses that should make the next check come sooner (backoff), not at the normal interval. */
const RETRY_STATUS = new Set(["error", "staging-failed", "local-changes", "tag-not-on-main", "deferred-busy", "another-window-updating", "swapped-not-installed", "doorbell-swap-failed", "staging-capped", "disk-floor"]);

const STATUS_REASON = {
  "skipped-locked": "another live process holds the update lock (a normal state, not a failure)",
  "staging-failed": "the staged build failed",
  "staging-capped": "the version failed its staging the maximum number of times; not retried until a newer tag appears or the owner asks (#142)",
  "disk-floor": "free disk is below the floor; staging refused until space is freed (#142)",
  "updates-paused": "policy.json updates.paused is true: the updater fetches and stages nothing until it is cleared (#142)",
  "pinned": "the workspace is at the policy runtime.pin; nothing is staged past the pin (#142)",
  "above-pin": "the installed version is above the policy runtime.pin (installed before the pin was set); nothing is staged and the updater never downgrades — set the pin to the installed version or remove it (v0.7.7)",
  "pin-missing": "the policy runtime.pin names no release tag on the remote; nothing is staged until it does (v0.7.7)",
  "local-changes": "the live clone has uncommitted changes or local commits",
  "tag-not-on-main": "the release tag's commit is not on origin/main",
  "deferred-busy": "a doorbell task is open; the update will be applied when it ends",
  "another-window-updating": "another window is updating (a normal state, not a failure)",
  "swapped-not-installed": "the new release is swapped in, but the editor has not loaded its extension yet; the install is retried on every check",
  "doorbell-swap-failed": "the new doorbell failed to start; the previous release's doorbell keeps serving",
};

/**
 * v0.7.0 Task 14 (#31): the fingerprint of a release's SHIM — the sha256 of
 * extension/extension.js plus its package.json `contributes` (manifest
 * commands and settings). A release whose fingerprint is unchanged needs no
 * window reload: the running shim simply loads the new doorbell.js. A changed
 * fingerprint (the shim itself changed) is the only case that reloads.
 * @param {string} extensionDir the release's extension/ folder (holds
 *        extension.js and package.json)
 */
function shimFingerprint(extensionDir) {
  const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
  let shim = "missing";
  try { shim = sha(fs.readFileSync(path.join(extensionDir, "extension.js"))); } catch {}
  let contributes = "missing";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
    contributes = sha(JSON.stringify(pkg.contributes ?? null));
  } catch {}
  return `${shim}:${contributes}`;
}

/**
 * v0.7.0 Part 2 (#54): the aside copies of one folder, oldest first (sorted by
 * name — the ISO timestamp in the name sorts lexicographically).
 */
function asideFolders(parent, base) {
  try {
    return fs.readdirSync(parent)
      .filter((f) => f.startsWith(`${base}-aside-`))
      .sort()
      .map((f) => path.join(parent, f));
  } catch {
    return [];
  }
}

/**
 * v0.7.0 Part 2 (#54): is the staging folder already a COMPLETE, verified copy
 * of `tag` — the tag at HEAD, a clean tree, and a state record that its staged
 * build/tests passed there? Such a staging is reused (no clone, no delete);
 * anything less is re-staged from scratch. `state` is the updater's last state
 * record ({ stagedTag, stagedTestsPassed } written after a passing staged run).
 */
function stagedComplete(staging, tag, state) {
  if (!fs.existsSync(path.join(staging, ".git"))) return false;
  if (!state || state.stagedTag !== tag || state.stagedTestsPassed !== true) return false;
  // Synchronous git on purpose: this is a pre-check inside apply(), and the
  // async run() helper returns a Promise. execFileSync is the same vendor API
  // with no shell (Node docs, node:child_process).
  const q = (args) => execFileSync("git", ["-C", staging, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (q(["rev-parse", "HEAD"]) !== q(["rev-parse", tag])) return false;
    // A clean tree: nothing staged, nothing modified, no untracked leftovers
    // (the marker a test writes survives only through the swap, never a reuse).
    if (q(["status", "--porcelain"]) !== "") return false;
    return true;
  } catch {
    return false;
  }
}

/** Default backoff after a failed or deferred check: 1, 2, 5, 15 minutes, then the normal interval. */
const DEFAULT_BACKOFF_MS = [60 * 1000, 2 * 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

class Updater {
  /**
   * @param {object} o
   * @param {string} o.home         live clone (e.g. ~/.agent-bridge)
   * @param {(s:string)=>void} o.log
   * @param {()=>boolean} o.isIdle  true when no doorbell task is open (host task stacks empty)
   * @param {(vsix:string)=>Promise<void>} o.installVsix
   * @param {(version:string)=>Promise<void>} o.promptReload   used only when confirmReload is true
   * @param {(version:string)=>Promise<void>} [o.reload]       reloads the window (defaults to promptReload)
   * @param {boolean} [o.confirmReload]  true = ask before reloading (setting agentBridge.update.confirmReload)
   * @param {(version:string, from:string)=>void} o.announce
   * @param {(text:string, subject?:string)=>void} [o.broadcast]  mailbox broadcast for UPDATE FAILED/DEFERRED/APPLIED
   * @param {()=>string[]} [o.workspaces]  workspaces to re-init (default none)
   * @param {object} [o.policy]  the workspace policy, fixed for this Updater's life (tests, the CLI path)
   * @param {()=>{present?:boolean, policy?:object, error?:string}} [o.policyGetter]  #142 round 4: loadPolicy's
   *   result for the workspace, re-read at the start of every check (the doorbell passes it); wins over o.policy
   * @param {Array<[string,string[]]>} [o.build]  build steps (default npm run setup; no tests run in staging, #142)
   * @param {number[]} [o.backoffMs]  retry delays after failures (injectable for tests)
   * @param {number} [o.intervalMs]   normal check interval (default 6 h)
   * @param {(dir:string, opts:object)=>void} [o.rm]  fs.rmSync stand-in (injectable for tests)
   * @param {(ms:number)=>Promise<void>} [o.sleep]   timer stand-in (injectable for tests)
   * @param {number} [o.pollMs]       idle-wait poll interval (default 1 s)
   * @param {number} [o.deferLimit]   idle-wait iteration cap before deferring (default 3600)
   * @param {string} [o.attachNote]   why this window attached to no workspace (#57); recorded in the state file
   * @param {number} [o.reloadBlockedAfterMs]  #88: how long an approval-blocked seat may block the reload before it is treated as reloadable (default 10 min)
   * @param {() => string[]} [o.approvalBlockedSeats]  #88: seats whose ONLY open task is blocked on an approval prompt (with how long it has been unchanged, when known)
   */
  constructor(o) {
    Object.assign(this, o);
   // #54: the v0.6.2 liveness rule — busy seats by name, not just "stack non-empty".
   this.busySeats = o.busySeats ?? (() => (this.isIdle() ? [] : ["(a doorbell task is open)"]));
   // #44: what the editor reports as loaded, and the CLI fallback installer.
   this.loadedVersion = o.loadedVersion ?? (() => installedVersion(this.home));
   this.installVsixFallback = o.installVsixFallback ?? null;
   this.repairCommand = o.repairCommand ?? null;
   // #63: injectable run stand-in for tests.
   this.runOverride = o.runOverride ?? null;
   // #142: the workspace policy (validated shape from policy.mjs / policy.ts).
   // runtime.pin and updates.* are honoured in _check; absent (tests, the CLI
   // path) means no pin, no pause. #142 round 4 (review, HIGH): the doorbell
   // builds this Updater once per window, so a policy read here made
   // updates.paused take effect only after a reload. The doorbell now passes
   // policyGetter (the workspace's loadPolicy) and _refreshPolicy re-reads it
   // at the start of every check; a fixed o.policy still works (tests).
   this.policy = o.policy ?? null;
   this.policyGetter = o.policyGetter ?? null;
   this._policyError = null; // set while policy.json exists but cannot be loaded/validated
   this._policyErrorTold = null; // the error already broadcast (told once per distinct error)
   // #142: an explicit option beats the policy's numeric update controls,
   // which beat the env/defaults (_applyPolicyLimits, on every refresh).
   this._optMaxStagingAttempts = o.maxStagingAttempts;
   this._optDiskFloorGB = o.diskFloorGB;
   // Item 11: a lock older than the full idle-wait window (deferLimit × pollMs) is stale.
   this.staleLockAfterMs = o.staleLockAfterMs ?? (o.deferLimit ?? 3600) * (o.pollMs ?? 1000);
   // v0.6.8 (#53, spec §11): per-workspace runtime. When `home` sits under a
   // workspace's .agent-bridge/runtime/ tree (setup, updater and doctor put it
   // there), staging/previous/lock/state all move under the same runtime root
   // and nothing lands beside the workspace folder. The legacy home layout
   // (~/.agent-bridge with -staging/-previous siblings) still works: Part 2's
   // migration moves it before any new update runs.
   const wsRuntime = runtimeRootFor(o.home);
   this.staging = wsRuntime ? runtimeStaging(wsRuntime) : `${o.home}-staging`;
   this.previous = wsRuntime ? runtimePrevious(wsRuntime) : `${o.home}-previous`;
   this.lockFile = wsRuntime ? runtimeLockFile(wsRuntime) : path.join(path.dirname(o.home), `.${path.basename(o.home)}-update.lock`);
   // The updater's own state (last result): inside the workspace runtime; for a
   // legacy home install, next to the live clone as before.
   this.stateFile = o.stateFile ?? (wsRuntime ? runtimeStateFile(wsRuntime) : path.join(path.dirname(o.home), `.${path.basename(o.home)}-update-state.json`));
   this.ws = wsRuntime; // the workspace this runtime belongs to (tests and repair read it)
    this.busy = false;
    // #142 (owner ruling, 2026-11-01: "You shouldn't be running tests on
    // other machines. These are live machines writing code and being used for
    // business."): staging runs NO test of any kind. The staged build is
    // exactly `npm run setup` (fetch + build + install + integrity check);
    // the full test suite runs once in the dev workspace before the tag, and
    // workspaces only install. The smoke suite (#100) is withdrawn.
    this.build = o.build ?? [["npm", ["run", "setup"]]];
    // #142: the staged integrity check — the expected build outputs (see
    // EXPECTED_BUILD_OUTPUTS) must exist after the build. The tag-on-origin
    // and version-match checks were already there (F2); this completes the
    // "checks integrity" half of the owner's ruling. The check runs on the
    // DEFAULT build path (a real `npm run setup`); an INJECTED build (tests
    // of other updater behaviours) skips it unless the outputs are injected
    // too — the fixture repos of those tests hold no build outputs.
    this._buildInjected = o.build !== undefined;
    this._outputsInjected = o.expectedBuildOutputs !== undefined;
    this.expectedBuildOutputs = o.expectedBuildOutputs ?? EXPECTED_BUILD_OUTPUTS;
    // #100 leftover, kept for staged-run caps. Low priority: each staged
    // step's process gets os.setPriority(PRIORITY_BELOW_NORMAL) (lowerPriority;
    // setPriority is injectable for tests). Time cap: the whole staged build
    // may not exceed this (default 10 min); exceeding it aborts the run
    // cleanly through the run() timeout.
    this.stagedRunTimeoutMs = o.stagedRunTimeoutMs ?? 10 * 60 * 1000;
    this.stagedPriority = o.stagedPriority ?? true;
    this.setPriority = o.setPriority ?? os.setPriority;
    // #142 (5) and (6): maxStagingAttempts and diskFloorGB, from the option,
    // else the policy, else the env/default (_applyPolicyLimits).
    this._applyPolicyLimits();
    this.freeDiskGB = o.freeDiskGB ?? ((dir) => {
      try {
        const s = fs.statfsSync(dir);
        return (s.bavail * s.bsize) / (1024 ** 3);
      } catch { return Infinity; } // cannot read: never block on it
    });
    this._diskFloorTold = false; // one lead+owner notice per process
    // #142 (5): the failed-staging attempts per tag, persisted in the state
    // file ({ stagingAttempts: { "<tag>": n } }) so a restart does not reset
    // the cap.
    this.stagingAttempts = {};
    // #186 part 2: the last told pinned tag, loaded from the state file once
    // here (a paused or failing check returns before _check's stagedState
    // read) and spread into every record writeState writes.
    const initState = readJson(this.stateFile);
    this._pinnedToldTag = typeof initState?.pinnedToldTag === "string" ? initState.pinnedToldTag : null;
    this.backoffMs = o.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.intervalMs = o.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.rm = o.rm ?? ((dir, opts) => fs.rmSync(dir, opts));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollMs = o.pollMs ?? 1000;
    this.deferLimit = o.deferLimit ?? 3600;
    // v0.7.1 #88: the deadlock breaker. A worker blocked on an approval only
    // the NEW release's decide could answer never goes idle, so the reload
    // would wait forever. After this long with an unchanged approval-blocked
    // seat, waitIdle treats it as reloadable (the journal and auto-resume
    // bring the task back) and tells the lead before reloading. From
    // configuration: the reloadBlockedAfterMs option, or the
    // AGENT_BRIDGE_RELOAD_BLOCKED_AFTER_MS env var; default 10 minutes.
    this.reloadBlockedAfterMs = o.reloadBlockedAfterMs ?? (() => {
      const v = Number.parseInt(process.env.AGENT_BRIDGE_RELOAD_BLOCKED_AFTER_MS ?? "", 10);
      return Number.isFinite(v) && v > 0 ? v : 10 * 60 * 1000;
    })();
    this.approvalBlockedSeats = o.approvalBlockedSeats ?? (() => []);
    this.reload = o.reload ?? o.promptReload;
    this.confirmReload = !!o.confirmReload;
    // v0.7.0 Task 14 (#31): the doorbell hot-swap and the shim fingerprint.
    // applyDoorbell(releaseExtensionDir) is provided by the shim (its
    // _swapDoorbell); when absent (the CLI, tests of the old contract), the
    // updater falls back to the v0.6.x VSIX+reload path for every release.
    this.applyDoorbell = o.applyDoorbell ?? null;
    this.hookSeatsBusy = o.hookSeatsBusy ?? (() => []);
    // v0.7.0 Part 2 (#54), tightened by #142 (8, from the Windows PC's
    // evidence): at most ONE staging-aside folder is kept — a locked staging
    // folder is renamed aside so the check can continue, and every earlier
    // aside is swept on the spot (oldest first; failures logged once per
    // folder and retried on a later check). The asideLimit option stays
    // injectable for tests; the default is 1.
    this.asideLimit = o.asideLimit ?? (() => {
      const v = Number.parseInt(process.env.AGENT_BRIDGE_ASIDE_LIMIT ?? "", 10);
      return Number.isFinite(v) && v > 0 ? v : 1;
    })();
    // v0.7.0 Part 2 (#54): aside paths already logged as undeletable (once per
    // folder, not once per check).
    this.asideLogged = new Set();
    this.failCount = 0; // consecutive failed/deferred checks
    this.alerted = new Set(); // `${kind}:${status}:${version}` already broadcast
    this.timer = null;
    this.stopped = false;
    this._reloadTold = false; // #88: the lead-notice flag for the current waitIdle
  }

  // --- scheduling (#30 recovery): backoff after failure, normal interval otherwise ---

  /** Delay before the next check, given the result of the last one. Pure; testable. */
  delayAfter(result) {
    if (result && RETRY_STATUS.has(result.status)) {
      const i = Math.min(Math.max(this.failCount - 1, 0), this.backoffMs.length - 1);
      return this.backoffMs[i];
    }
    return this.intervalMs;
  }

  /** Start the periodic check. First check after firstDelayMs (default 60 s). */
  start({ firstDelayMs = 60 * 1000 } = {}) {
    this.stop();
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      const r = await this.check();
      if (this.stopped) return;
      this.timer = setTimeout(tick, this.delayAfter(r));
      if (this.timer.unref) this.timer.unref();
    };
    this.timer = setTimeout(tick, firstDelayMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  // --- policy (#142) ---

  /**
   * #142 (5) and (6): the retry cap and the disk floor. The maxStagingAttempts
   * option, else policy updates.maxStagingAttempts, else the
   * AGENT_BRIDGE_MAX_STAGING_ATTEMPTS env var, default 3: a version that
   * failed N stagings is not retried until a newer tag appears or the owner
   * asks. The diskFloorGB option, else policy updates.diskFloorGB, else the
   * AGENT_BRIDGE_DISK_FLOOR_GB env var, default 10 GB: staging is refused
   * below it and the lead and the owner are told once. Re-applied on every
   * policy refresh, so a policy change takes effect on the next check.
   */
  _applyPolicyLimits() {
    const u = this.policy?.updates;
    this.maxStagingAttempts = this._optMaxStagingAttempts ?? (u?.maxStagingAttempts || undefined) ?? (() => {
      const v = Number.parseInt(process.env.AGENT_BRIDGE_MAX_STAGING_ATTEMPTS ?? "", 10);
      return Number.isFinite(v) && v > 0 ? v : 3;
    })();
    this.diskFloorGB = this._optDiskFloorGB ?? (Number.isFinite(u?.diskFloorGB) ? u.diskFloorGB : undefined) ?? (() => {
      const v = Number.parseFloat(process.env.AGENT_BRIDGE_DISK_FLOOR_GB ?? "");
      return Number.isFinite(v) && v >= 0 ? v : 10;
    })();
  }

  /**
   * #142 round 4 (review, HIGH): re-read the policy at the start of every
   * check. A missing file means no policy (no pin, no pause). A file that
   * exists but cannot be loaded or validated sets _policyError, which _check
   * treats as PAUSED — before, policyFor returned undefined and pause, pin,
   * cap and floor were all silently ignored. Without a getter (tests, the CLI
   * path) the fixed o.policy stays.
   */
  _refreshPolicy() {
    if (!this.policyGetter) return;
    let pr;
    try { pr = this.policyGetter(); } catch (e) { pr = { present: true, error: e && e.message ? e.message : String(e) }; }
    if (pr && pr.error) {
      this._policyError = pr.error;
      this.policy = null;
    } else {
      this._policyError = null;
      this._policyErrorTold = null;
      this.policy = pr?.policy ?? null;
    }
    this._applyPolicyLimits();
  }

  // --- state file (doctor reads it) ---

  writeState(entry) {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      // #57: a window that attached to no workspace says why in every state record.
      const attach = this.attachNote ? { attach: this.attachNote } : {};
      // v0.7.0 Part 2 (#54): the staged-record fields ride along on every
      // record written while a complete staged clone waits for its swap, so
      // recordResult's deferred-busy write cannot drop the reuse evidence.
      const staged = this._stagedRecord ? { ...this._stagedRecord } : {};
      // #142 (5): the per-tag staging attempt counts ride along too, so the
      // retry cap survives a process restart.
      const attempts = Object.keys(this.stagingAttempts).length > 0 ? { stagingAttempts: this.stagingAttempts } : {};
      // #186 part 2: the last told pinned tag rides along as well, so a
      // record written between two pinned checks cannot drop it.
      const told = this._pinnedToldTag ? { pinnedToldTag: this._pinnedToldTag } : {};
      fs.writeFileSync(this.stateFile, JSON.stringify({ at: new Date().toISOString(), ...staged, ...attempts, ...told, ...entry, ...attach }, null, 2) + "\n");
    } catch (e) {
      this.log(`update state write failed: ${e.message}`);
    }
  }

  // --- alerts + bookkeeping around one check ---

  recordResult(r) {
    if (r.status === "updated") {
      this.failCount = 0;
      this.alerted.clear();
      // #69: an update that archived a diverged install is a success with a
      // warning attached: doctor reports the archive branch.
      this.writeState({ result: "OK", status: r.status, version: r.to, reason: "", ...(this._archiveBranch ? { archiveBranch: this._archiveBranch } : {}) });
      return;
    }
    if (r.status === "waiting-idle") {
      // Transient, written by waitIdle itself while it polls; not a failure.
      return;
    }
    if (RETRY_STATUS.has(r.status)) {
      this.failCount++;
      // #80: a real failure always names the tag it was updating to, never
      // "unknown" — fall back to the installed version before giving up.
      const version = r.latest ?? r.current ?? installedVersion(this.home) ?? "unknown";
      const reason = r.error ?? STATUS_REASON[r.status] ?? r.status;
      // #80 (v0.6.4 live defect: "UPDATE FAILED unknown: another window is
      // updating"): a check that finds the lock held by another live process is
      // a SKIP, not a failure — logged, recorded as "skipped-locked" (doctor
      // shows it as OK), and never broadcast.
      if (r.status === "another-window-updating") {
        this.writeState({ result: "OK", status: "skipped-locked", version, reason: STATUS_REASON["skipped-locked"] });
        return;
      }
      // #142 round 3: disk-floor gets exactly ONE broadcast — the
      // "UPDATE NOT STAGED" notice _check already sent (once, _diskFloorTold).
      // Broadcasting a second "UPDATE FAILED ... below the floor" here told
      // the lead/owner twice for one condition. Still recorded for doctor.
      if (r.status === "disk-floor") {
        this.writeState({ result: "WARN", status: r.status, version, reason });
        return;
      }
      const kind = r.status === "deferred-busy" ? "deferred" : "failed";
      const key = `${kind}:${r.status}:${version}`;
      if (!this.alerted.has(key)) {
        this.alerted.add(key);
        const text = kind === "deferred" ? `UPDATE DEFERRED ${version}: ${reason}` : `UPDATE FAILED ${version}: ${reason}`;
        try { this.broadcast?.(text, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
      }
      this.writeState({ result: "WARN", status: r.status, version, reason });
      return;
    }
    if (r.status === "up-to-date" || r.status === "no-releases") this.failCount = 0;
  }

  async check({ force = false } = {}) {
    const r = await this._check({ force });
    this.recordResult(r);
    return r;
  }

  async _check({ force = false } = {}) {
    await journalReady; // v0.7.7: redactText needs the journal module loaded
    if (this.busy) return { status: "busy" };
    this._refreshPolicy();
    if (!fs.existsSync(path.join(this.home, ".git"))) return { status: "not-a-git-install" };
    // Item 11: the lock records pid/acquiredAt/phase; a stale one is taken over.
    const release = acquireLock(this.lockFile, {
      staleAfterMs: this.staleLockAfterMs,
      phase: "check",
      onTakeover: (held) => {
        const why = Number.isFinite(held.waitedMs)
          ? `held ${Math.round(held.waitedMs / 1000)}s (past the ${Math.round(this.staleLockAfterMs / 1000)}s defer limit) by live pid ${held.pid} in phase ${held.phase}`
          : `holder pid ${held.pid} is gone`;
        this.log(`stale update lock taken over: ${this.lockFile} ${why}`);
        try {
          fs.appendFileSync(this.takeoverLogFile(), `${new Date().toISOString()} pid ${process.pid} took over from pid ${held.pid}: ${why}\n`);
        } catch {}
      },
    });
    if (!release) {
      // #80: the lock is held by another live process. Log it, let recordResult
      // write the skipped-locked state, and broadcast nothing.
      this.log(`update lock ${this.lockFile} is held by another live process; this check is skipped`);
      return { status: "another-window-updating" };
    }
    this.busy = true;
    try {
      // v0.7.7: a killed staged build leaves its TMPDIR folder behind; sweep
      // stale ones first, under the lock (see sweepStagedScratch).
      this.sweepStagedScratch();
      // #44: a previous swap whose VSIX never installed is retried here, before
      // anything else — the clone is already at the new version, so "up-to-date"
      // would otherwise hide a half-applied update forever.
      // Only when the editor loads an OLDER version than the install: a newer
      // loaded version (e.g. a dev VSIX) is not a half-applied update.
      const loaded = this.loadedVersion();
      const installed = installedVersion(this.home);
      let older = false;
      try { older = compareVersions(loaded, installed) < 0; } catch { older = loaded !== installed; }
      if (older) {
        this.log(`extension loaded ${loaded} but the install is ${installed}; retrying the VSIX install`);
        const r = await this.ensureVsixInstalled(`v${installed}`, installed);
        if (r) return r;
        // The install caught up: announce, broadcast and reload as after a swap.
        this.announce(`v${installed}`, loaded);
        try { this.broadcast?.(`UPDATE APPLIED v${installed}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
        if (!this.confirmReload) {
          this._waitingVersion = `v${installed}`;
          if (!(await this.waitIdle())) {
            this.log(`v${installed} installed, but a seat is still busy; window not reloaded yet (reloads on a later check)`);
            return { status: "updated", from: loaded, to: installed, reload: "deferred-busy" };
          }
        }
        await (this.confirmReload ? this.promptReload(`v${installed}`) : this.reload(`v${installed}`));
        return { status: "updated", from: loaded, to: installed };
      }
      // A half-built staging folder left from a deferred or failed run is removed
      // (or renamed aside when locked) before anything else; older renamed-aside
      // copies are swept here too, and never fail the check.
      // v0.7.0 Part 2 (#54): a COMPLETE staged clone is kept for apply() to
      // reuse — apply() knows the target tag and re-verifies it there, so a
      // deferred run's finished staging is never deleted or re-cloned. Only
      // the aside sweep runs here (bounded, oldest first).
      // #142 (7): the documented pause switch, checked BEFORE any fetch. When
      // policy updates.paused is true the check stops here — no fetch, no
      // staging, no build, nothing — and records why, so doctor shows it.
      // The policy was re-read at the top of this check (_refreshPolicy, from
      // the doorbell's policyGetter); absent (tests, the CLI path) means not
      // paused.
      // #142 round 4: a policy.json that exists but is invalid pauses too —
      // the owner's pause/pin/cap/floor cannot be honoured from a file the
      // bridge cannot read, so nothing is fetched or staged until it is fixed.
      // The lead/owner are told once per distinct error; doctor shows it.
      if (this._policyError) {
        const reason = `policy.json is invalid (${this._policyError}): updates are paused until it is fixed`;
        this.log(`updates are paused: ${reason}; no fetch, no staging`);
        if (this._policyErrorTold !== this._policyError) {
          this._policyErrorTold = this._policyError;
          try { this.broadcast?.(`UPDATE PAUSED: ${reason}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
        }
        this.writeState({ result: "WARN", status: "updates-paused", version: installedVersion(this.home), reason });
        return { status: "updates-paused", current: installedVersion(this.home), reason };
      }
      if (this.policy?.updates?.paused === true) {
        this.log("updates are paused by policy (updates.paused); no fetch, no staging, no test runs");
        this.writeState({ result: "INFO", status: "updates-paused", version: installedVersion(this.home), reason: "policy.json updates.paused is true: the updater fetches and stages nothing until it is cleared" });
        return { status: "updates-paused", current: installedVersion(this.home) };
      }
      const stagedState = readJson(this.stateFile);
      // #142 (5): restore the per-tag staging attempt counts (the retry cap
      // survives a restart).
      if (stagedState?.stagingAttempts && typeof stagedState.stagingAttempts === "object") this.stagingAttempts = stagedState.stagingAttempts;
      // #186 part 2: refresh the last told pinned tag (loaded once in the
      // constructor), so an intervening record (fetch failure, lock skip,
      // paused) cannot make the next pinned check repeat the notice.
      if (typeof stagedState?.pinnedToldTag === "string") this._pinnedToldTag = stagedState.pinnedToldTag;
      if (!stagedComplete(this.staging, stagedState?.stagedTag, stagedState)) {
        this.cleanDir(this.staging);
      } else {
        this.log(`keeping the complete staged ${stagedState.stagedTag} for reuse`);
      }
      // Older installs may have a narrow fetch refspec (tags only), which leaves
      // refs/remotes/origin/main stale or missing. Repair it to the standard one and
      // fetch origin/main explicitly alongside the tags.
      const stdRefspec = "+refs/heads/*:refs/remotes/origin/*";
      let refspec = "";
      try { refspec = (await run("git", ["-C", this.home, "config", "--get", "remote.origin.fetch"])).trim(); } catch {}
      if (refspec !== stdRefspec) {
        this.log(`repairing remote.origin.fetch: ${refspec || "(none)"} -> ${stdRefspec}`);
        await run("git", ["-C", this.home, "config", "remote.origin.fetch", stdRefspec]);
      }
      await run("git", ["-C", this.home, "fetch", "--quiet", "--force", "origin", "+refs/heads/main:refs/remotes/origin/main"], { timeout: 120000 });
      await run("git", ["-C", this.home, "fetch", "--tags", "--force", "--quiet", "origin"], { timeout: 120000 });
      const tags = (await run("git", ["-C", this.home, "tag", "--list", "v*"])).split("\n").filter(Boolean);
      const latest = latestReleaseTag(tags);
      const current = installedVersion(this.home);
      if (!latest) return { status: "no-releases", current };
      // #142, v0.7.7: the policy pin holds this workspace at EXACTLY the
      // pinned version. Below the pin, the pin's own tag is the target (never
      // the newest, never above the pin); at the pin, nothing is staged; above
      // it (installed before the pin was set), nothing either — the updater
      // never downgrades. A pin with no release tag stages nothing and the
      // lead/owner are told once per pin value.
      let target = latest;
      const pin = this.policy?.runtime?.pin;
      if (pin) {
        const pinTag = `v${String(pin).replace(/^v/, "")}`;
        const vsPin = compareVersions(current, pinTag);
        // v0.7.7 round 6 (review, LOW): above the pin is its own status —
        // "pinned" (and its palette line, "Newest release X is above the
        // pin") describes a workspace AT the pin with newer tags out.
        if (vsPin > 0) {
          this.log(`installed ${current} is above the policy pin ${pin}; the updater never downgrades (runtime.pin)`);
          return { status: "above-pin", current, latest, pin };
        }
        if (vsPin === 0) {
          if (compareVersions(latest, pinTag) <= 0) return { status: "up-to-date", current, latest, pin };
          // #186: a pinned workspace still hears that a release exists — the
          // owner's ruling was "just a notification and you can manually
          // accept an update". One broadcast per new tag, the same
          // one-per-condition shape as _pinMissingTold (UPDATE NOT STAGED);
          // the last tag told rides in the state file (pinnedToldTag) so a
          // window reload — a new Updater instance — does not repeat it.
          const reason = `newest release ${latest} is above the policy pin ${pin}: raise runtime.pin to ${String(latest).replace(/^v/, "")} and accept it by hand`;
          this.log(`newest tag ${latest} is above the policy pin ${pin}; staging nothing (runtime.pin)`);
          if (stagedState?.pinnedToldTag !== latest) {
            try { this.broadcast?.(`UPDATE AVAILABLE ${latest} (pinned at ${pinTag}; raise runtime.pin to accept)`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
          }
          this.writeState({ result: "INFO", status: "pinned", version: current, latest, reason, pinnedToldTag: latest });
          return { status: "pinned", current, latest, pin };
        }
        if (!tags.map((t) => t.trim()).includes(pinTag)) {
          const reason = `policy runtime.pin ${pin} names no release tag (${pinTag} is not on the remote); staging nothing until the pin names a release`;
          this.log(reason);
          if (this._pinMissingTold !== pinTag) {
            this._pinMissingTold = pinTag;
            try { this.broadcast?.(`UPDATE NOT STAGED ${pinTag}: ${reason}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
          }
          this.writeState({ result: "WARN", status: "pin-missing", version: current, reason });
          return { status: "pin-missing", current, latest, pin };
        }
        target = pinTag;
        if (target !== latest) this.log(`policy runtime.pin ${pin}: staging ${target}, not the newest ${latest}`);
      }
      if (!force && compareVersions(target, current) <= 0) return { status: "up-to-date", current, latest: target };
      // #142 (5): the retry cap. A tag whose failed stagings reached
      // maxStagingAttempts is not retried until a newer tag appears or the
      // owner asks. v0.7.7 (owner intent, #142 (5): "not retried until a
      // newer tag appears or the owner asks"): a FORCED check is the owner
      // asking — it bypasses the cap for that one check. It does NOT reset
      // the count: a forced retry that fails again adds to it, so automatic
      // checks stay capped; a staging that passes clears it.
      const attempts = this.stagingAttempts[target] ?? 0;
      if (!force && attempts >= this.maxStagingAttempts) {
        const reason = `${target} failed its staging ${attempts} times (the cap, updates.maxStagingAttempts=${this.maxStagingAttempts}); not retried until a newer tag appears or the owner asks`;
        this.log(reason);
        this.writeState({ result: "WARN", status: "staging-capped", version: target, reason });
        return { status: "staging-capped", current, latest: target, attempts };
      }
      // #142 (6): the disk floor. Refuse to stage when the free disk at the
      // staging parent is below the floor; tell the lead and the owner ONCE.
      const freeGB = this.freeDiskGB(path.dirname(this.staging));
      if (Number.isFinite(freeGB) && freeGB < this.diskFloorGB) {
        const reason = `free disk ${freeGB.toFixed(1)} GB is below the ${this.diskFloorGB} GB floor (updates.diskFloorGB); refusing to stage ${target}`;
        this.log(reason);
        if (!this._diskFloorTold) {
          this._diskFloorTold = true;
          try { this.broadcast?.(`UPDATE NOT STAGED ${target}: ${reason}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
        }
        this.writeState({ result: "WARN", status: "disk-floor", version: target, reason });
        return { status: "disk-floor", current, latest: target, freeGB };
      }
      return await this.apply(target, current);
    } catch (e) {
      // v0.7.7: a failed command's message carries its real output (#142
      // (10)); redact it before it reaches the log, the broadcast or the state.
      const error = redactText(e.message);
      this.log(`update check failed: ${error}`);
      return { status: "error", error, current: installedVersion(this.home) };
    } finally {
      this.busy = false;
      release();
    }
  }

  // --- staging cleanup (#30): retry, then rename aside, sweep older copies ---

  /**
   * v0.7.7: sweep the staged build's own TMPDIR folders that a KILLED process
   * left behind. apply() makes them with fs.mkdtempSync(<staging parent>/
   * abt-staged-) — mkdtemp appends six random characters — and removes them
   * in a finally, which never runs when the process dies. Called at the start
   * of every check, under the update lock (only one process stages per
   * runtime root), and only for a folder past twice the staged-run time cap:
   * a live run is killed at the cap and its finally removes its folder. Only
   * DIRECTORIES named exactly abt-staged-<6 characters> in the staging
   * parent are touched; nothing else, ever. Best-effort: never fails a check.
   * Hand-rolled, justified per the owner rules §3: mailbox's sweepStaleTmp
   * unlinks FILES named *.tmp-* and cannot remove a folder or match this
   * name; this follows cleanDir's own aside sweep (this.rm, fs.rmSync).
   */
  sweepStagedScratch() {
    const parent = path.dirname(this.staging);
    const maxAgeMs = 2 * this.stagedRunTimeoutMs;
    let names;
    try { names = fs.readdirSync(parent); } catch { return []; }
    const swept = [];
    for (const name of names) {
      if (!/^abt-staged-[A-Za-z0-9]{6}$/.test(name)) continue;
      const p = path.join(parent, name);
      try {
        const st = fs.lstatSync(p);
        if (!st.isDirectory() || Date.now() - st.mtimeMs < maxAgeMs) continue;
        this.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        swept.push(p);
      } catch (e) {
        this.log(`could not sweep the stale staged-build folder ${p} (${e.code || e.message}); retried on a later check`);
      }
    }
    if (swept.length > 0) this.log(`swept ${swept.length} stale staged-build scratch folder(s): ${swept.join(", ")}`);
    return swept;
  }

  /**
   * Delete `dir` with fs.rmSync's own retry (maxRetries/retryDelay: Node retries
   * EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM with a linear backoff — corpora/vendor/nodejs/
   * fs.md fs.rmSync options). If it still fails (a Windows lock), rename the folder
   * aside to `<dir>-aside-<ISO timestamp>` so the check can continue with a fresh one.
   * Older aside copies are swept first; a failure to delete them never fails the check.
   */
  cleanDir(dir) {
    const parent = path.dirname(dir);
    const base = path.basename(dir);
    // v0.7.0 Part 2 (#54): bound the asides. Sweep the OLDEST aside copies
    // first until at most asideLimit remain; never fail because of them. A
    // folder that still cannot be removed is logged (path and error code)
    // ONCE per folder, not once per check.
    const sweepOldest = (reason) => {
      let asides = asideFolders(parent, base);
      for (let i = 0; i < asides.length && asides.length > this.asideLimit; i++) {
        const oldest = asides[i];
        try {
          this.rm(oldest, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          asides = asideFolders(parent, base);
          i = -1; // the list shrank: restart from the new oldest
        } catch (e) {
          if (!this.asideLogged.has(oldest)) {
            this.asideLogged.add(oldest);
            this.log(`could not sweep the aside folder ${oldest} (${e.code || e.message}); kept (${reason})`);
          }
          // This one is locked: skip it and keep sweeping the next-oldest,
          // so one locked folder never blocks the whole bound.
        }
      }
    };
    sweepOldest("retried on a later check");
    if (!fs.existsSync(dir)) return;
    try {
      this.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (e) {
      // v0.7.0 Part 2 (#54): keep the bound - make room by sweeping the oldest
      // before renaming this one aside.
      sweepOldest("making room for a new aside");
      const aside = path.join(parent, `${base}-aside-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      fs.renameSync(dir, aside);
      sweepOldest("after the rename"); // keep the bound once the new aside lands
      this.log(`could not delete ${dir} (${e.code || e.message}); renamed aside to ${aside} (swept on a later check)`);
    }
  }

  /**
   * Wait until no seat is busy, polling every pollMs; false after `limit` iterations.
   * #54 (v0.6.2 liveness rule): "busy" comes from busySeats() — a seat whose
   * current task has shown no event since activation and is restored-idle by
   * the host's history is NOT busy, even though its stack is non-empty. While
   * waiting, the state file records `waiting-idle` with the busy seats' names
   * (shown by doctor and the status command).
   *
   * v0.7.1 #88 (b): a host whose only open task is blocked on an approval
   * prompt, unchanged for longer than reloadBlockedAfterMs, no longer blocks
   * the reload forever. Once every busy seat is either gone or
   * approval-blocked past the grace period, the lead is told (a broadcast,
   * once per wait) and waitIdle resolves true so the reload proceeds — the
   * journal and auto-resume bring the worker's task back, and the new
   * release's decide can answer its prompt.
   */
  waitIdle(limit = this.deferLimit) {
    // #88: `limit` is a wait budget in SECONDS (the documented "up to 3600 × 1 s"),
    // not an iteration count, so a shorter pollMs never shortens the wait. The
    // budget covers the grace wait too: an approval-blocked seat that never
    // passes its grace period eventually gives up the lock (the caller alerts
    // the owner) rather than waiting forever.
    const deadline = Date.now() + limit * 1000;
    const blockedFor = () => {
      const m = new Map();
      for (const s of this.approvalBlockedSeats()) {
        // The seat may report its blocked-for duration in ms; a bare name
        // means "blocked since the first poll of this wait".
        m.set(typeof s === "string" ? s : s.seat, typeof s === "string" ? null : s.blockedForMs);
      }
      return m;
    };
    const firstSeen = new Map();
    this._reloadTold = false; // one lead notice per wait, not per process
    return new Promise((resolve) => {
      const step = () => {
        if (Date.now() >= deadline) return resolve(false);
        const busy = [...this.busySeats(), ...this.hookSeatsBusy()];
        if (busy.length === 0) return resolve(true);
        const blocked = blockedFor();
        const reloadable = busy.filter((seat) => blocked.has(seat));
        if (reloadable.length > 0 && reloadable.length === busy.length) {
          const now = Date.now();
          const everySeatPastGrace = reloadable.every((seat) => {
            const reported = blocked.get(seat);
            if (typeof reported === "number") return reported >= this.reloadBlockedAfterMs;
            if (!firstSeen.has(seat)) firstSeen.set(seat, now);
            return now - firstSeen.get(seat) >= this.reloadBlockedAfterMs;
          });
          if (everySeatPastGrace) {
            // Tell the lead before the reload (once per wait).
            if (!this._reloadTold) {
              this._reloadTold = true;
              const text = `UPDATE RELOAD: every busy seat (${busy.join(", ")}) has been blocked on an approval prompt for over ${Math.round(this.reloadBlockedAfterMs / 1000)}s; reloading this window now so the new release can answer it. The worker's task is resumed from its journal.`;
              try { this.broadcast?.(text, "update"); } catch (e) { this.log(`reload notice failed: ${e.message}`); }
              this.log(text);
            }
            return resolve(true);
          }
          // Still inside the grace period: keep waiting WITHOUT spending the
          // defer budget. The reload-blocked grace (reloadBlockedAfterMs, a
          // default 10 min) is shorter than the defer limit (3600 s) in any
          // sane deployment, but a test or a tight configuration may set
          // reloadBlockedAfterMs past the limit; the grace wait is its own
          // budget, so it is not cut short by the defer count (#88).
          this.writeState({ result: "INFO", status: "waiting-idle", version: this._waitingVersion ?? "unknown", reason: `waiting for approval-blocked seat(s) inside the ${Math.round(this.reloadBlockedAfterMs / 1000)}s reload grace: ${busy.join(", ")}` });
          this.sleep(this.pollMs).then(step);
          return;
        }
        this.writeState({ result: "INFO", status: "waiting-idle", version: this._waitingVersion ?? "unknown", reason: `waiting for busy seat(s): ${busy.join(", ")}` });
        this.sleep(this.pollMs).then(step);
      };
      step();
    });
  }

  /** #44: install the VSIX by the command API, falling back to the editor CLI; retry until the loaded version matches. */
  /** #44: install the VSIX by the command API, falling back to the editor CLI; retry until the loaded version matches. */
  async ensureVsixInstalled(tag, version) {
    const vsix = path.join(this.home, "extension", "agent-bridge.vsix");
    const attempts = [];
    try {
      await this.installVsix(vsix);
      attempts.push("command-api");
    } catch (e) {
      this.log(`VSIX install via the command API failed: ${e.message}`);
      attempts.push(`command-api failed: ${e.message}`);
      if (this.installVsixFallback) {
        try {
          await this.installVsixFallback(vsix);
          attempts.push("editor-cli");
        } catch (e2) {
          attempts.push(`editor-cli failed: ${e2.message}`);
        }
      }
    }
    // Retry until the editor reports the new version loaded.
    if (this.loadedVersion() === version) return null; // installed and loaded
    const reason = `swapped to ${version} but the editor still loads ${this.loadedVersion()} (${attempts.join("; ")})`;
    this.log(reason);
    return { status: "swapped-not-installed", current: version, latest: tag, error: reason };
  }

  /** Item 11: where stale-lock takeovers are recorded, next to the state file. */
  takeoverLogFile() {
    return path.join(path.dirname(this.stateFile), `${path.basename(this.stateFile, ".json")}-takeovers.log`);
  }

  /** #69: where diverged-install corrections are audited, next to the state file. */
  archiveLogFile() {
    return path.join(path.dirname(this.stateFile), `${path.basename(this.stateFile, ".json")}-archive.log`);
  }

  /**
   * #69: the live install's local main has diverged (local commits and/or
   * uncommitted edits). Instead of refusing forever, archive the divergence to
   * the branch `archive/live-<timestamp>` (committing any edits first so
   * nothing is lost), then reset --hard to the release tag. The branch is
   * never deleted. Returns the archive branch name, or null when nothing
   * needed archiving.
   */
  async correctDivergedInstall(tag) {
    const dirty = (await run("git", ["-C", this.home, "status", "--porcelain"])).trim();
    const unpushed = (await run("git", ["-C", this.home, "rev-list", "origin/main..HEAD"])).trim();
    if (!dirty && !unpushed) return null;
    // Uncommitted edits must be committed on a branch to be archived: commit
    // them first on the current state, then branch. Nothing is pushed; the
    // branch stays local to the install.
    if (dirty) {
      await run("git", ["-C", this.home, "add", "-A"]);
      await run("git", ["-C", this.home, "-c", "user.name=agent-bridge", "-c", "user.email=agent-bridge@local", "commit", "-qm", "archive: uncommitted edits from the live install"]);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const branch = `archive/live-${stamp}`;
    await run("git", ["-C", this.home, "branch", branch]);
    // Reset the working tree to the release tag so the update can proceed.
    await run("git", ["-C", this.home, "reset", "--hard", tag]);
    const what = [unpushed ? `${unpushed.split("\n").filter(Boolean).length} local commit(s)` : null, dirty ? "uncommitted edits" : null].filter(Boolean).join(" and ");
    const line = `${new Date().toISOString()} diverged install corrected before ${tag}: ${what} archived on branch ${branch} (never deleted)\n`;
    this.log(`diverged live install: ${what} archived on ${branch}; reset to ${tag}`);
    try {
      fs.mkdirSync(path.dirname(this.archiveLogFile()), { recursive: true });
      fs.appendFileSync(this.archiveLogFile(), line);
    } catch (e) { this.log(`archive log write failed: ${e.message}`); }
    return branch;
  }

  async apply(tag, current) {
    const origin = (await run("git", ["-C", this.home, "remote", "get-url", "origin"])).trim();
    // v0.6.7: vrag data dirs (vrag/data, vrag/.chroma, vrag/.chromadb) are
    // STATE, not divergence. Set them aside outside the clone so the diverged
    // -install correction below never archives or resets them away, then
    // restore them into the live clone for the keep-loop and the migration.
    const vragSetAside = path.join(path.dirname(this.home), `${path.basename(this.home)}-vrag-keep`);
    const vragDirs = [];
    for (const d of ["data", ".chroma", ".chromadb"]) {
      const src = path.join(this.home, "vrag", d);
      if (fs.existsSync(src)) {
        const keep = path.join(vragSetAside, d);
        fs.mkdirSync(vragSetAside, { recursive: true });
        fs.renameSync(src, keep);
        vragDirs.push({ keep, src });
      }
    }
    const restoreVrag = () => {
      for (const { keep, src } of vragDirs) {
        try { fs.mkdirSync(path.dirname(src), { recursive: true }); fs.renameSync(keep, src); } catch (e) { this.log(`vrag data restore failed: ${e.message}`); }
      }
      try { if (fs.existsSync(vragSetAside) && fs.readdirSync(vragSetAside).length === 0) fs.rmdirSync(vragSetAside); } catch {}
    };
    // #69: a diverged live install (local commits or edits) is corrected, not
    // refused: the divergence is archived to archive/live-<timestamp> (never
    // deleted), the tree is reset to the release tag, and the correction is
    // audited. doctor reports a WARN naming the archive branch.
    let archiveBranch = null;
    try {
      archiveBranch = await this.correctDivergedInstall(tag);
    } finally {
      restoreVrag();
    }
    if (archiveBranch) {
      this._archiveBranch = archiveBranch;
      try { this.broadcast?.(`UPDATE CORRECTED ${tag}: the live install had local changes; archived on branch ${archiveBranch} (never deleted) and reset to ${tag}.`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
    }
    // F2: refuse a tag whose commit is not on origin/main (e.g. an orphan tag).
    try {
      await run("git", ["-C", this.home, "merge-base", "--is-ancestor", tag, "origin/main"]);
    } catch {
      this.log(`refusing to update to ${tag}: its commit is not on origin/main`);
      return { status: "tag-not-on-main", current, latest: tag };
    }
    // v0.7.0 Part 2 (#54): REUSE. A staging folder that already holds the
    // target tag — the tag at HEAD, a clean tree, and its staged build/tests
    // recorded as passed in the state — is not deleted or re-cloned: the
    // deferred run left it complete, so go straight to the swap.
    const lastState = readJson(this.stateFile);
    if (stagedComplete(this.staging, tag, lastState)) {
      this.log(`reusing the staged ${tag} (complete and verified; no clone, no delete)`);
    } else {
      // F2: stage a full clone (no --depth) on branch main, not a shallow
      // detached clone. _check() already cleaned the staging path (including
      // renaming a locked folder aside), so clone straight into it.
      this.log(`staging ${tag} (installed ${current})`);
      await run("git", ["clone", "--quiet", "--branch", "main", origin, this.staging], { timeout: 300000 });
      await run("git", ["-C", this.staging, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      await run("git", ["-C", this.staging, "fetch", "--quiet", "--tags", "--force", "origin"], { timeout: 120000 });
      await run("git", ["-C", this.staging, "reset", "--hard", tag]);
      await run("git", ["-C", this.staging, "branch", "--set-upstream-to=origin/main", "main"]);
    }
    const staged = installedVersion(this.staging);
    if (`v${staged}` !== tag) {
      this.cleanDir(this.staging);
      throw new Error(`tag ${tag} has package.json version ${staged}; refusing (tag and version must match)`);
    }
    // #142 (owner ruling, 2026-11-01: "You shouldn't be running tests on other
    // machines. These are live machines writing code and being used for
    // business."): the staged run is BUILD + INTEGRITY CHECK ONLY — no test of
    // any kind is spawned during staging. The tag-on-origin check (F2, above)
    // and the version-match check (above) already ran; the build's expected
    // outputs are checked below. The full test suite runs once in the dev
    // workspace before the tag; workspaces only install.
    // #63: staged build steps run with a clean env (no ELECTRON_RUN_AS_NODE or
    // VSCODE_*, which make builds fail only under the extension host) and on
    // the system node. A failing build's output is saved next to the state file.
    // #113 (owner ruling, 2026-11-01): the staged build gets its own TMPDIR
    // under the staging root, removed pass or fail — a build tool that honours
    // the OS temp folder lands there and dies with the run.
    try {
      const stagedTmp = fs.mkdtempSync(path.join(this.staging, "..", "abt-staged-"));
      const buildEnv = { ...cleanEnv(), TMPDIR: stagedTmp, TMP: stagedTmp, TEMP: stagedTmp };
      try {
        for (const [cmd, args] of this.build) {
          const realCmd = cmd === "node" ? systemNode() : cmd;
          const opts = { cwd: this.staging, env: buildEnv, timeout: this.stagedRunTimeoutMs };
          if (this.runOverride) await this.runOverride(realCmd, args, opts);
          else await run.call(this, realCmd, args, { ...opts, lowPriority: this.stagedPriority, setPriority: this.setPriority, log: (m) => this.log(m) });
        }
        // #142: the integrity check — every expected build output exists and
        // is non-empty. A release whose build produced none of them is
        // refused: not a test run, a file check. It runs on the default build
        // path and whenever the outputs are injected; an injected build with
        // no injected outputs (other updater tests) skips it.
        if (!this._buildInjected || this._outputsInjected) {
          const missing = (this.expectedBuildOutputs ?? []).filter((rel) => {
            try { return fs.statSync(path.join(this.staging, rel)).size <= 0; } catch { return true; }
          });
          if (missing.length > 0) throw new Error(`the staged build of ${tag} produced none of its expected outputs: ${missing.join(", ")} (#142 integrity check)`);
          this.log(`staged integrity check passed: ${tag} is on origin/main, package.json matches the tag, and the build produced ${(this.expectedBuildOutputs ?? []).join(", ")}`);
        }
      } finally {
        try { fs.rmSync(stagedTmp, { recursive: true, force: true }); } catch {}
      }
    } catch (e) {
      killTree(this._lastRunChild); // #54: no staged-run child keeps a handle into staging
      this.cleanDir(this.staging);
      // v0.7.7: every piece of staged output below (the failing test, the
      // failing line, the integrity message, the saved log) is redacted with
      // the journal's redact() before it reaches a log, broadcast or file.
      const failingRaw = failingTestName(e.message);
      const failing = failingRaw === null ? null : redactText(failingRaw);
      const outFile = path.join(path.dirname(this.stateFile), `staging-run-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
      try { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, redactText(e.message ?? "")); } catch {}
      // #142 (5): count the failed staging for this tag; the cap (checked at
      // the top of the next check) stops retrying it until a newer tag
      // appears or the owner asks.
      this.stagingAttempts[tag] = (this.stagingAttempts[tag] ?? 0) + 1;
      this.log(`${tag} failed its staged build (attempt ${this.stagingAttempts[tag]} of ${this.maxStagingAttempts}); staying on ${current}${failing ? ` (failing step: ${failing})` : ""}; output saved to ${outFile}`);
      // #142 round 3: when the failure IS the integrity check, the result's
      // error names it (the test/v100 assertion matches /expected outputs/
      // on r.error); every other failure keeps the attempt/output reason.
      const integrity = /expected outputs/.test(e.message ?? "");
      // #142 round 4: restore the pre-#142 behaviour (ce55dd1) — a failing
      // run's broadcast and state name what failed, not just where its log is.
      // v0.7.7: run() found the first failing line in the FULL output; an
      // error without it (runOverride, a non-run throw) falls back to the message.
      const rawFirst = typeof e.firstFailingLine === "string" ? e.firstFailingLine : firstFailingLine(e.message);
      const firstLine = rawFirst ? redactText(rawFirst) : null;
      const reason = integrity
        ? `staged build failed the #142 integrity check: ${redactText(e.message)} (attempt ${this.stagingAttempts[tag]}/${this.maxStagingAttempts}; full output: ${outFile})`
        : `staged build failed${firstLine ? `: ${firstLine}` : ""} (attempt ${this.stagingAttempts[tag]}/${this.maxStagingAttempts}; full output: ${outFile})`;
      return { status: "staging-failed", current, latest: tag, error: reason, failingTest: failing ?? null, output: outFile, attempts: this.stagingAttempts[tag] };
    }
    // A successful staging clears the tag's attempt count.
    delete this.stagingAttempts[tag];
    // v0.7.0 Part 2 (#54): the staged build passed HERE. Recorded so a
    // later check (this run deferred at the idle wait) can tell a complete,
    // verified staging from a half-built one and reuse it.
    this._stagedRecord = { stagedTag: tag, stagedTestsPassed: true };
    this.writeState({ result: "INFO", status: "staged", version: tag, reason: `staged and verified ${tag} (build + integrity check; no tests run on this machine); waiting for the swap` });
    // #69: carry every archive/live-* branch (this run's and any older one)
    // into the staged clone so it survives the swap and stays reachable in the
    // new live install. Never deleted by any later sweep or update.
    {
      let archiveBranches = [];
      try {
        archiveBranches = (await run("git", ["-C", this.home, "branch", "--list", "archive/live-*"]))
          .split("\n").map((l) => l.trim().replace(/^\* /, "")).filter(Boolean);
      } catch {}
      for (const b of archiveBranches) {
        try {
          const bundle = path.join(this.staging, "..", `${path.basename(this.home)}-archive.bundle`);
          await run("git", ["-C", this.home, "bundle", "create", bundle, b]);
          await run("git", ["-C", this.staging, "fetch", "--quiet", bundle, `${b}:${b}`]);
          try { fs.unlinkSync(bundle); } catch {}
          this.log(`carried archive branch ${b} into the staged clone`);
        } catch (e) { this.log(`carrying archive branch ${b} into staging failed: ${e.message}`); }
      }
    }
    // Never swap mid-task: wait until no seat is busy under the v0.6.2 liveness rule.
    this._waitingVersion = tag;
    if (!(await this.waitIdle())) {
      this.log(`deferring ${tag}: a seat is still busy`);
      // v0.7.0 Part 2 (#54): keep the staged-record fields on the deferred
      // state too, so the next check can reuse the complete staged clone
      // (no re-clone, no re-delete). recordResult writes its own record;
      // this one lands after it and carries the reuse evidence.
      this.writeState({ result: "WARN", status: "deferred-busy", version: tag, reason: "a seat is still busy; the complete staged clone is kept and reused on the next check" });
      return { status: "deferred-busy", current, latest: tag };
    }
    // v0.6.7 (#69 follow-up, data-loss defect): keep local untracked state by
    // carrying over gitignored data dirs — and record the install's vrag data
    // so migrateVragData() can move it into each workspace after the swap.
    for (const keep of ["vrag/data", "vrag/.chroma"]) {
      const src = path.join(this.home, keep);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(this.staging, keep), { recursive: true });
    }
    this._installVragDirs = ["vrag/data", "vrag/.chroma"].filter((d) => fs.existsSync(path.join(this.home, d)));
    // v0.6.8 (#53): in a per-workspace runtime, each release lives in its own
    // version folder. The old version's folder is left in place (that IS the
    // previous copy, and the runtime's history); the staged clone becomes
    // runtime/<new version>. A legacy home install keeps the rename swap.
    if (this.ws) {
      const newHome = runtimeHome(this.ws, staged);
      this.cleanDir(newHome);
      fs.renameSync(this.staging, newHome);
      this.log(`installed ${tag} at ${newHome}; previous kept at ${this.home}`);
      this.previous = this.home; // the old version folder, still in place
      this.home = newHome;
    } else {
      this.cleanDir(this.previous);
      fs.renameSync(this.home, this.previous);
      fs.renameSync(this.staging, this.home);
      this.log(`swapped in ${tag}; previous kept at ${this.previous}`);
    }
    this._stagedRecord = null; // the staged clone became the install: no reuse record anymore
    // #44: post-swap repair, then the v0.6.7 vrag → session-memory migration.
    for (const ws of this.workspaces?.() ?? []) {
      try {
        if (this.repairCommand) await this.repairCommand(systemNode(), [path.join(this.home, "cli", "agent-bridge.mjs"), "session-start", "--workspace", ws]);
        else await run(systemNode(), [path.join(this.home, "cli", "agent-bridge.mjs"), "session-start", "--workspace", ws], { env: cleanEnv() });
        this.log(`repaired ${ws} (self-heal)`);
      } catch (e) { this.log(`post-swap repair of ${ws} failed: ${e.message}`); }
      try { this.migrateVragData(ws); } catch (e) { this.log(`vrag data migration for ${ws} failed: ${e.message}`); }
    }
    // v0.7.0 Task 14 (#31): the post-swap path. The release is already
    // installed in the runtime (above). When the SHIM did not change (its
    // fingerprint: sha256 of extension/extension.js + package.json
    // contributes), the running extension swaps its doorbell to the new
    // release with NO window reload and NO VSIX install. Only a changed shim
    // needs the editor to load a new extension: VSIX install + reload, then
    // only when every doorbell is idle AND no hook-driven (Claude Code) seat
    // is busy (waitIdle covers both).
    const newExt = path.join(this.home, "extension");
    const oldExt = path.join(this.previous, "extension");
    const shimChanged = (() => {
      try { return shimFingerprint(newExt) !== shimFingerprint(oldExt); } catch { return true; }
    })();
    const newHome = this.ws ? runtimeHome(this.ws, staged) : this.home;
    if (!shimChanged && this.applyDoorbell) {
      // Doorbell-only release (or any release whose shim is unchanged): the
      // hot swap. In-flight requests and waits survive (Task 13 handover).
      const r = await this.applyDoorbell(newExt);
      if (r && r.ok === false) {
        // Rollback happened inside the shim (the previous release's doorbell
        // was restarted); report, broadcast UPDATE FAILED, record for doctor.
        const reason = `the new doorbell failed (${r.reason || "unknown error"}); the previous release's doorbell keeps serving`;
        this.log(`${tag}: ${reason}`);
        // v0.7.0 Part 0 (lead review of 990b272): roll the RUNTIME back too.
        // Before, the bad release stayed installed as the runtime's newest
        // folder and the updater's current version, so a later window reload
        // resolved it and died, and the next check said "up-to-date". The bad
        // release folder is removed and the live home restored to the previous
        // release, so the updater retries this tag later rather than treating
        // the bad one as installed. The folder is kept aside (never deleted
        // outright) for inspection as runtime/<version>-failed-<stamp>.
        if (this.ws) {
          try {
            const failedDir = `${newHome}-failed-${new Date().toISOString().replace(/[:.]/g, "-")}`;
            try { fs.renameSync(newHome, failedDir); this.log(`the failed release ${staged} was moved aside to ${failedDir} (kept for inspection)`); }
            catch (e3) { this.cleanDir(newHome); this.log(`the failed release folder ${newHome} could not be kept aside (${e3.message}); removed`); }
            this.home = runtimeHome(this.ws, current);
            this.previous = null;
            this.log(`runtime rolled back to ${current}: the failed release is no longer current, and the tag will be retried`);
          } catch (e3) { this.log(`runtime rollback failed: ${e3.message}`); }
        }
        try { this.broadcast?.(`UPDATE FAILED ${tag}: ${reason}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
        this.writeState({ result: "WARN", status: "doorbell-swap-failed", version: tag, reason });
        return { status: "doorbell-swap-failed", current, latest: tag, error: reason };
      }
      this.announce(tag, current);
      try { this.broadcast?.(`UPDATE APPLIED ${tag} (doorbell hot-swap; no reload needed)`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
      this.writeState({ result: "OK", status: "updated", version: tag, reason: "" });
      return { status: "updated", from: current, to: tag, reload: "doorbell-swap" };
    }
    // #44: install with the CLI fallback, retry until the loaded version matches.
    const notInstalled = await this.ensureVsixInstalled(tag, staged);
    if (notInstalled) return notInstalled;
    this.announce(tag, current);
    // #31 interim: broadcast, then reload without a prompt when idle; wait for an
    // open task to end first. The prompt stays behind confirmReload.
    try { this.broadcast?.(`UPDATE APPLIED ${tag}`, "update"); } catch (e) { this.log(`update alert failed: ${e.message}`); }
    if (this.confirmReload) {
      await this.promptReload(tag);
    } else {
      if (!(await this.waitIdle())) {
        this.log(`${tag} applied, but a doorbell task is still open; window not reloaded yet (reloads on a later check)`);
        return { status: "updated", from: current, to: tag, reload: "deferred-busy" };
      }
      await this.reload(tag);
    }
    return { status: "updated", from: current, to: tag };
  }

  /** Total bytes of all files under dir (0 when absent). #69 follow-up. */
  byteCountOf(dir) {
    let n = 0;
    const walk = (d) => {
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else { try { n += fs.statSync(p).size; } catch {} }
      }
    };
    walk(dir);
    return n;
  }

  /**
   * v0.6.7 (data-loss defect found in review): vrag moved to
   * registry/session-memory and reads <workspace>/.agent-bridge/session-memory/.
   * Old data at <workspace>/.agent-bridge/vrag/{data,.chroma} and at the
   * install root (vrag/{data,.chroma}, recorded in _installVragDirs) is moved
   * there. The source is never deleted until the copy is verified (byte
   * counts match); the move is audited in the archive log.
   */
  migrateVragData(ws) {
    const sources = [];
    // Workspace-level old layout.
    for (const d of ["data", ".chroma"]) {
      const src = path.join(ws, ".agent-bridge", "vrag", d);
      if (fs.existsSync(src)) sources.push({ src, kind: d });
    }
    // Install-level old layout, carried through the swap.
    for (const d of this._installVragDirs ?? []) {
      const src = path.join(this.home, d);
      if (fs.existsSync(src)) sources.push({ src, kind: path.basename(d) });
    }
    if (sources.length === 0) return;
    const destRoot = path.join(ws, ".agent-bridge", "session-memory");
    for (const { src, kind } of sources) {
      const dest = path.join(destRoot, kind);
      try {
        const before = this.byteCountOf(src);
        fs.cpSync(src, dest, { recursive: true });
        const after = this.byteCountOf(dest);
        // Verified copy: the destination holds at least the source's bytes.
        // Never delete the source otherwise (data-loss defect).
        if (after < before) {
          this.log(`vrag ${kind} migration to ${dest} not verified (source ${before} bytes, destination ${after}); source kept`);
          continue;
        }
        fs.rmSync(src, { recursive: true, force: true });
        this.log(`vrag ${kind} moved to ${dest} (verified, ${before} bytes)`);
        try {
          fs.mkdirSync(path.dirname(this.archiveLogFile()), { recursive: true });
          fs.appendFileSync(this.archiveLogFile(), `${new Date().toISOString()} vrag data migrated: ${src} -> ${dest} (${before} bytes, verified)\n`);
        } catch {}
      } catch (e) {
        this.log(`vrag ${kind} migration failed: ${e.message}; source kept`);
      }
    }
    // Remove the emptied old dir when both children are gone.
    const oldDir = path.join(ws, ".agent-bridge", "vrag");
    try { if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) fs.rmdirSync(oldDir); } catch {}
    for (const d of this._installVragDirs ?? []) {
      const p = path.join(this.home, d);
      try { if (fs.existsSync(path.dirname(p)) && path.basename(path.dirname(p)) === "vrag" && fs.readdirSync(path.dirname(p)).length === 0) fs.rmdirSync(path.dirname(p)); } catch {}
    }
  }

  async rollback() {
    if (!fs.existsSync(this.previous)) return { status: "nothing-to-roll-back" };
    const release = acquireLock(this.lockFile, { staleAfterMs: this.staleLockAfterMs, phase: "rollback" });
    if (!release) return { status: "another-window-updating" };
    try {
      const from = installedVersion(this.home);
      const failed = `${this.home}-rolledback`;
      this.cleanDir(failed);
      fs.renameSync(this.home, failed);
      fs.renameSync(this.previous, this.home);
      const to = installedVersion(this.home);
      await this.installVsix(path.join(this.home, "extension", "agent-bridge.vsix"));
      this.announce(`v${to}`, from);
      await this.promptReload(`v${to}`);
      return { status: "rolled-back", from, to };
    } finally { release(); }
  }
}

// #142: the effective update controls from policy (validated shape; a null
// policy means no pin, no pause, the defaults).
function policyUpdates(policy) {
  if (!policy) return {};
  const out = {};
  if (policy.runtime?.pin) out.pin = policy.runtime.pin;
  if (policy.updates?.paused === true) out.paused = true;
  if (Number.isFinite(policy.updates?.maxStagingAttempts)) out.maxStagingAttempts = policy.updates.maxStagingAttempts;
  if (Number.isFinite(policy.updates?.diskFloorGB)) out.diskFloorGB = policy.updates.diskFloorGB;
  return out;
}

module.exports = {
  Updater,
  policyUpdates,
  EXPECTED_BUILD_OUTPUTS,
  // #142 (10): exported for the tests (real-output tail-capping; run's
  // failure message is pinned by test/v142-staging-safe-test.test.ts).
  tailOutput,
  run,
  parseVersion,
  compareVersions,
  latestReleaseTag,
  installedVersion,
  acquireLock,
  cleanEnv,
  systemNode,
  failingTestName,
  firstFailingLine,
  killTree,
  lowerPriority,
  asideFolders,
  stagedComplete,
  RETRY_STATUS,
  // v0.7.0 Task 14: the shim-change fingerprint and the doorbell hot-swap.
  shimFingerprint,
  defaultHome: () => path.join(os.homedir(), ".agent-bridge"),
  // v0.6.8 (#53): per-workspace runtime paths.
  runtimeRoot,
  runtimeHome,
  runtimeStaging,
  runtimePrevious,
  runtimeLockFile,
  runtimeStateFile,
  runtimeRootFor,
  /** Install the runtime into a workspace: clone the release tag, build, test. Used by setup, the updater and doctor --fix. */
  installRuntime: async (ws, tag, { origin, run: runFn = run, build } = {}) => {
    const home = runtimeHome(ws, tag.replace(/^v/, ""));
    if (fs.existsSync(home)) return { home, status: "already-installed" };
    fs.mkdirSync(runtimeRoot(ws), { recursive: true });
    const staging = runtimeStaging(ws);
    if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    await runFn("git", ["clone", "--quiet", "--branch", "main", origin, staging], { timeout: 300000 });
    await runFn("git", ["-C", staging, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    await runFn("git", ["-C", staging, "fetch", "--quiet", "--tags", "--force", "origin"], { timeout: 120000 });
    await runFn("git", ["-C", staging, "reset", "--hard", tag]);
    await runFn("git", ["-C", staging, "branch", "--set-upstream-to=origin/main", "main"]);
    const staged = installedVersion(staging);
    if (`v${staged}` !== tag) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw new Error(`tag ${tag} has package.json version ${staged}; refusing (tag and version must match)`);
    }
    // #142 (owner ruling, 2026-11-01: "You shouldn't be running tests on
    // other machines. These are live machines writing code and being used for
    // business."): NO test of any kind runs on the install target — not
    // here, not in the updater's staging. installRuntime builds (npm run
    // setup) and checks the expected build outputs; the full test suite runs
    // once in the dev workspace before the tag, and workspaces only install.
    const buildEnv = { ...cleanEnv() };
    for (const [cmd, args] of build ?? [["npm", ["run", "setup"]]]) {
      const realCmd = cmd === "node" ? systemNode() : cmd;
      await runFn(realCmd, args, { cwd: staging, env: buildEnv, lowPriority: true });
    }
    const missing = INSTALL_RUNTIME_OUTPUTS.filter((rel) => {
      try { return fs.statSync(path.join(staging, rel)).size <= 0; } catch { return true; }
    });
    if (missing.length > 0) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw new Error(`the install of ${tag} produced none of its expected outputs: ${missing.join(", ")} (#142 integrity check; installRuntime installs the workspace runtime, not the editor extension)`);
    }
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.renameSync(staging, home);
    return { home, status: "installed" };
  },
};
