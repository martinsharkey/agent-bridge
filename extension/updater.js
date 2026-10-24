// Agent Bridge self-updater.
//
// Follows release tags (vX.Y.Z) on the bridge's git remote. A new release is staged in a
// separate clone, built and tested there, and only then swapped in for the live clone
// (~/.agent-bridge by default). The previous clone is kept for rollback. CLI, hooks and
// server pick the new code up from the clone; the extension reinstalls its VSIX and asks
// before reloading the window.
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

class Updater {
  /**
   * @param {object} o
   * @param {string} o.home         live clone (e.g. ~/.agent-bridge)
   * @param {(s:string)=>void} o.log
   * @param {()=>boolean} o.isIdle  true when no bridge request is in flight
   * @param {(vsix:string)=>Promise<void>} o.installVsix
   * @param {(version:string)=>Promise<void>} o.promptReload
   * @param {(version:string, from:string)=>void} o.announce
   * @param {()=>string[]} [o.workspaces]  workspaces to re-init (default none)
   * @param {Array<[string,string[]]>} [o.build]  build/test steps (default npm run setup; npm test)
   */
  constructor(o) {
    Object.assign(this, o);
    this.staging = `${o.home}-staging`;
    this.previous = `${o.home}-previous`;
    this.lockFile = path.join(path.dirname(o.home), `.${path.basename(o.home)}-update.lock`);
    this.busy = false;
    // Build/verify steps run in the staged clone; injectable for tests.
    this.build = o.build ?? [["npm", ["run", "setup"]], ["npm", ["test"]]];
  }

  async check({ force = false } = {}) {
    if (this.busy) return { status: "busy" };
    if (!fs.existsSync(path.join(this.home, ".git"))) return { status: "not-a-git-install" };
    const release = acquireLock(this.lockFile);
    if (!release) return { status: "another-window-updating" };
    this.busy = true;
    try {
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
      return { status: "error", error: e.message };
    } finally {
      this.busy = false;
      release();
    }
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
    // F2: stage a full clone (no --depth) on branch main, not a shallow detached clone.
    fs.rmSync(this.staging, { recursive: true, force: true });
    this.log(`staging ${tag} (installed ${current})`);
    await run("git", ["clone", "--quiet", "--branch", "main", origin, this.staging], { timeout: 300000 });
    await run("git", ["-C", this.staging, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    await run("git", ["-C", this.staging, "fetch", "--quiet", "--tags", "--force", "origin"], { timeout: 120000 });
    await run("git", ["-C", this.staging, "reset", "--hard", tag]);
    await run("git", ["-C", this.staging, "branch", "--set-upstream-to=origin/main", "main"]);
    const staged = installedVersion(this.staging);
    if (`v${staged}` !== tag) {
      fs.rmSync(this.staging, { recursive: true, force: true });
      throw new Error(`tag ${tag} has package.json version ${staged}; refusing (tag and version must match)`);
    }
    try {
      for (const [cmd, args] of this.build) await run(cmd, args, { cwd: this.staging });
    } catch (e) {
      fs.rmSync(this.staging, { recursive: true, force: true });
      this.log(`${tag} failed build/tests in staging; staying on ${current}`);
      return { status: "staging-failed", current, latest: tag, error: e.message };
    }
    // Never swap mid-request.
    for (let i = 0; !this.isIdle(); i++) {
      if (i > 3600) return { status: "deferred-busy", current, latest: tag };
      await new Promise((r) => setTimeout(r, 1000));
    }
    // Keep local untracked state (e.g. vrag data) by carrying over gitignored data dirs.
    for (const keep of ["vrag/data", "vrag/.chroma"]) {
      const src = path.join(this.home, keep);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(this.staging, keep), { recursive: true });
    }
    fs.rmSync(this.previous, { recursive: true, force: true });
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
    await this.promptReload(tag);
    return { status: "updated", from: current, to: tag };
  }

  async rollback() {
    if (!fs.existsSync(this.previous)) return { status: "nothing-to-roll-back" };
    const release = acquireLock(this.lockFile);
    if (!release) return { status: "another-window-updating" };
    try {
      const from = installedVersion(this.home);
      const failed = `${this.home}-rolledback`;
      fs.rmSync(failed, { recursive: true, force: true });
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

module.exports = { Updater, parseVersion, compareVersions, latestReleaseTag, installedVersion, acquireLock, defaultHome: () => path.join(os.homedir(), ".agent-bridge") };
