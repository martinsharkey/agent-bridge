// Agent Bridge self-updater.
//
// Follows release tags (vX.Y.Z) on the bridge's git remote. A new release is staged in a
// separate clone, built and tested there, and only then swapped in for the live clone
// (~/.agent-bridge by default). The previous clone is kept for rollback. CLI, hooks and
// server pick the new code up from the clone; the extension reinstalls its VSIX and
// reloads the window without a prompt when every doorbell host is idle (#31 interim),
// or asks first when agentBridge.update.confirmReload is set.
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
const { execFile } = require("node:child_process");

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

function run(cmd, args, opts = {}) {
  // On Windows npm and npx are .cmd scripts, which execFile runs only through a shell
  // (Node >= 20.12, CVE-2024-27980). The arguments here are fixed by this file, never user input.
  if (process.platform === "win32" && (cmd === "npm" || cmd === "npx")) {
    cmd = `${cmd}.cmd`;
    opts = { shell: true, ...opts };
  }
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: opts.timeout ?? 15 * 60 * 1000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")} failed: ${(stderr || err.message).toString().slice(-2000)}`));
      else resolve(stdout.toString());
    });
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** Version of the live install = root package.json version. */
function installedVersion(home) {
  return readJson(path.join(home, "package.json"))?.version ?? "0.0.0";
}

/**
 * Cross-window lock so only one VS Code window updates a machine at a time.
 * Returns a release function, or null if another live process holds it.
 */
function acquireLock(lockFile) {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const held = Number(fs.readFileSync(lockFile, "utf8"));
    if (held && held !== process.pid && alive(held)) return null;
  } catch {}
  fs.writeFileSync(lockFile, String(process.pid));
  return () => { try { if (Number(fs.readFileSync(lockFile, "utf8")) === process.pid) fs.unlinkSync(lockFile); } catch {} };
}

/** Result statuses that should make the next check come sooner (backoff), not at the normal interval. */
const RETRY_STATUS = new Set(["error", "staging-failed", "local-changes", "tag-not-on-main", "deferred-busy", "another-window-updating"]);

const STATUS_REASON = {
  "staging-failed": "the staged build or its tests failed",
  "local-changes": "the live clone has uncommitted changes or local commits",
  "tag-not-on-main": "the release tag's commit is not on origin/main",
  "deferred-busy": "a doorbell task is open; the update will be applied when it ends",
  "another-window-updating": "another window is updating",
};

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
   * @param {Array<[string,string[]]>} [o.build]  build/test steps (default npm run setup; npm test)
   * @param {number[]} [o.backoffMs]  retry delays after failures (injectable for tests)
   * @param {number} [o.intervalMs]   normal check interval (default 6 h)
   * @param {(dir:string, opts:object)=>void} [o.rm]  fs.rmSync stand-in (injectable for tests)
   * @param {(ms:number)=>Promise<void>} [o.sleep]   timer stand-in (injectable for tests)
   * @param {number} [o.pollMs]       idle-wait poll interval (default 1 s)
   * @param {number} [o.deferLimit]   idle-wait iteration cap before deferring (default 3600)
   * @param {string} [o.attachNote]   why this window attached to no workspace (#57); recorded in the state file
   */
  constructor(o) {
    Object.assign(this, o);
    this.staging = `${o.home}-staging`;
    this.previous = `${o.home}-previous`;
    this.lockFile = path.join(path.dirname(o.home), `.${path.basename(o.home)}-update.lock`);
    // The updater's own state (last result), next to the live clone — never in a workspace.
    this.stateFile = o.stateFile ?? path.join(path.dirname(o.home), `.${path.basename(o.home)}-update-state.json`);
    this.busy = false;
    // Build/verify steps run in the staged clone; injectable for tests.
    this.build = o.build ?? [["npm", ["run", "setup"]], ["npm", ["test"]]];
    this.backoffMs = o.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.intervalMs = o.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.rm = o.rm ?? ((dir, opts) => fs.rmSync(dir, opts));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollMs = o.pollMs ?? 1000;
    this.deferLimit = o.deferLimit ?? 3600;
    this.reload = o.reload ?? o.promptReload;
    this.confirmReload = !!o.confirmReload;
    this.failCount = 0; // consecutive failed/deferred checks
    this.alerted = new Set(); // `${kind}:${status}:${version}` already broadcast
    this.timer = null;
    this.stopped = false;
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

  // --- state file (doctor reads it) ---

  writeState(entry) {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      // #57: a window that attached to no workspace says why in every state record.
      const attach = this.attachNote ? { attach: this.attachNote } : {};
      fs.writeFileSync(this.stateFile, JSON.stringify({ at: new Date().toISOString(), ...entry, ...attach }, null, 2) + "\n");
    } catch (e) {
      this.log(`update state write failed: ${e.message}`);
    }
  }

  // --- alerts + bookkeeping around one check ---

  recordResult(r) {
    if (r.status === "updated") {
      this.failCount = 0;
      this.alerted.clear();
      this.writeState({ result: "OK", status: r.status, version: r.to, reason: "" });
      return;
    }
    if (RETRY_STATUS.has(r.status)) {
      this.failCount++;
      const version = r.latest ?? r.current ?? "unknown";
      const reason = r.error ?? STATUS_REASON[r.status] ?? r.status;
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
    if (this.busy) return { status: "busy" };
    if (!fs.existsSync(path.join(this.home, ".git"))) return { status: "not-a-git-install" };
    const release = acquireLock(this.lockFile);
    if (!release) return { status: "another-window-updating" };
    this.busy = true;
    try {
      // A half-built staging folder left from a deferred or failed run is removed
      // (or renamed aside when locked) before anything else; older renamed-aside
      // copies are swept here too, and never fail the check.
      this.cleanDir(this.staging);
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
      if (!force && compareVersions(latest, current) <= 0) return { status: "up-to-date", current, latest };
      return await this.apply(latest, current);
    } catch (e) {
      this.log(`update check failed: ${e.message}`);
      return { status: "error", error: e.message, current: installedVersion(this.home) };
    } finally {
      this.busy = false;
      release();
    }
  }

  // --- staging cleanup (#30): retry, then rename aside, sweep older copies ---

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
    // Sweep older renamed-aside copies; never fail because of them.
    try {
      for (const f of fs.readdirSync(parent)) {
        if (f.startsWith(`${base}-aside-`)) {
          try { this.rm(path.join(parent, f), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* still locked; try next check */ }
        }
      }
    } catch { /* parent unreadable: nothing to sweep */ }
    if (!fs.existsSync(dir)) return;
    try {
      this.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (e) {
      const aside = path.join(parent, `${base}-aside-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      fs.renameSync(dir, aside);
      this.log(`could not delete ${dir} (${e.code || e.message}); renamed aside to ${aside} (swept on a later check)`);
    }
  }

  /** Wait until isIdle(), polling every pollMs; false after `limit` iterations. */
  waitIdle(limit = this.deferLimit) {
    return new Promise((resolve) => {
      const step = () => {
        if (this.isIdle()) return resolve(true);
        if (limit-- <= 0) return resolve(false);
        this.sleep(this.pollMs).then(step);
      };
      step();
    });
  }

  async apply(tag, current) {
    const origin = (await run("git", ["-C", this.home, "remote", "get-url", "origin"])).trim();
    // F2: the live clone is someone's working copy. Refuse to touch it when it has
    // uncommitted changes, or local commits that origin/main does not have.
    const dirty = (await run("git", ["-C", this.home, "status", "--porcelain"])).trim();
    if (dirty) {
      this.log(`refusing to update ${this.home}: uncommitted changes:\n${dirty}`);
      return { status: "local-changes", current, latest: tag };
    }
    const unpushed = (await run("git", ["-C", this.home, "rev-list", "origin/main..HEAD"])).trim();
    if (unpushed) {
      this.log(`refusing to update ${this.home}: local commits not on origin/main:\n${unpushed}`);
      return { status: "local-changes", current, latest: tag };
    }
    // F2: refuse a tag whose commit is not on origin/main (e.g. an orphan tag).
    try {
      await run("git", ["-C", this.home, "merge-base", "--is-ancestor", tag, "origin/main"]);
    } catch {
      this.log(`refusing to update to ${tag}: its commit is not on origin/main`);
      return { status: "tag-not-on-main", current, latest: tag };
    }
    // F2: stage a full clone (no --depth) on branch main, not a shallow
    // detached clone. _check() already cleaned the staging path (including
    // renaming a locked folder aside), so clone straight into it.
    this.log(`staging ${tag} (installed ${current})`);
    await run("git", ["clone", "--quiet", "--branch", "main", origin, this.staging], { timeout: 300000 });
    await run("git", ["-C", this.staging, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    await run("git", ["-C", this.staging, "fetch", "--quiet", "--tags", "--force", "origin"], { timeout: 120000 });
    await run("git", ["-C", this.staging, "reset", "--hard", tag]);
    await run("git", ["-C", this.staging, "branch", "--set-upstream-to=origin/main", "main"]);
    const staged = installedVersion(this.staging);
    if (`v${staged}` !== tag) {
      this.cleanDir(this.staging);
      throw new Error(`tag ${tag} has package.json version ${staged}; refusing (tag and version must match)`);
    }
    try {
      for (const [cmd, args] of this.build) await run(cmd, args, { cwd: this.staging });
    } catch (e) {
      this.cleanDir(this.staging);
      this.log(`${tag} failed build/tests in staging; staying on ${current}`);
      return { status: "staging-failed", current, latest: tag, error: e.message };
    }
    // Never swap mid-task: wait until every doorbell host is idle.
    if (!(await this.waitIdle())) {
      this.log(`deferring ${tag}: a doorbell task is still open`);
      return { status: "deferred-busy", current, latest: tag };
    }
    // Keep local untracked state (e.g. vrag data) by carrying over gitignored data dirs.
    for (const keep of ["vrag/data", "vrag/.chroma"]) {
      const src = path.join(this.home, keep);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(this.staging, keep), { recursive: true });
    }
    this.cleanDir(this.previous);
    fs.renameSync(this.home, this.previous);
    fs.renameSync(this.staging, this.home);
    this.log(`swapped in ${tag}; previous kept at ${this.previous}`);
    for (const ws of this.workspaces?.() ?? []) {
      try {
        await run(process.execPath, [path.join(this.home, "cli", "agent-bridge.mjs"), "init", ws], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
        this.log(`re-initialised ${ws}`);
      } catch (e) { this.log(`re-init of ${ws} failed: ${e.message}`); }
    }
    await this.installVsix(path.join(this.home, "extension", "agent-bridge.vsix"));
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

  async rollback() {
    if (!fs.existsSync(this.previous)) return { status: "nothing-to-roll-back" };
    const release = acquireLock(this.lockFile);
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

module.exports = {
  Updater,
  parseVersion,
  compareVersions,
  latestReleaseTag,
  installedVersion,
  acquireLock,
  RETRY_STATUS,
  defaultHome: () => path.join(os.homedir(), ".agent-bridge"),
};
