// Issue #69: the updater corrects a diverged live install.
// When the live install's local main has local commits or edits, the updater
// no longer refuses: it archives them to branch archive/live-<timestamp>,
// resets to the release tag, audits the correction, and doctor reports a WARN
// naming the archive branch. The archive branch is never deleted.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Updater } = require(path.join(root, "extension", "updater.js"));
const doctorSrc = await import(pathToFileURL(path.join(root, "server", "src", "doctor.ts")).href);
const { checkUpdaterState, updaterStateFile } = doctorSrc;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
function release(work: string, version: string) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function fixture() {
  const base = mkdtemp("ab-v067u-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  const events: string[] = [];
  const mk = (build: Array<[string, string[]]> = ok) =>
    new Updater({
      home,
      build,
      log: () => {},
      isIdle: () => true,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`reload ${v}`); },
      announce: (v: string, from: string) => { events.push(`announce ${from}->${v}`); },
    });
  return { base, work, home, events, mk };
}
const ok: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];

function archiveBranches(home: string): string[] {
  return git(home, "branch", "--list", "archive/live-*").split("\n").map((l) => l.trim().replace(/^\* /, "")).filter(Boolean);
}
function stateFileFor(home: string): string {
  return updaterStateFile(home);
}

describe("v0.6.7 diverged-install self-correction (#69)", () => {
  it("local commits: archived to archive/live-<ts>, reset to the tag, update proceeds, doctor WARNs naming the branch", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // A local commit on the live install's main.
    fs.writeFileSync(path.join(f.home, "local.txt"), "local work");
    git(f.home, "add", "-A");
    git(f.home, "commit", "-qm", "local change");
    const r = await f.mk().check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    // The local commit is archived on a branch that still exists.
    const branches = archiveBranches(f.home);
    assert.strictEqual(branches.length, 1, `one archive branch, got ${branches.join(", ")}`);
    assert.match(branches[0], /^archive\/live-/);
    // The archived content is reachable on the branch.
    const archived = git(f.home, "show", `${branches[0]}:local.txt`).trim();
    assert.strictEqual(archived, "local work");
    // The state file / doctor reports a WARN naming the archive branch.
    const st = JSON.parse(fs.readFileSync(stateFileFor(f.home), "utf8"));
    assert.strictEqual(st.archiveBranch, branches[0]);
    const d = checkUpdaterState(stateFileFor(f.home));
    assert.strictEqual(d.status, "WARN");
    assert.ok(d.detail.includes(branches[0]), `doctor WARN names the archive branch: ${d.detail}`);
  });

  it("uncommitted edits: archived, reset to the tag, update proceeds, doctor WARNs naming the branch", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "dirty.txt"), "uncommitted edit");
    const r = await f.mk().check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    const branches = archiveBranches(f.home);
    assert.strictEqual(branches.length, 1, `one archive branch, got ${branches.join(", ")}`);
    const archived = git(f.home, "show", `${branches[0]}:dirty.txt`).trim();
    assert.strictEqual(archived, "uncommitted edit");
    const st = JSON.parse(fs.readFileSync(stateFileFor(f.home), "utf8"));
    assert.strictEqual(st.archiveBranch, branches[0]);
    const d = checkUpdaterState(stateFileFor(f.home));
    assert.strictEqual(d.status, "WARN");
    assert.ok(d.detail.includes(branches[0]));
  });

  it("local commits AND uncommitted edits together: both archived on one branch, update proceeds", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "committed.txt"), "committed work");
    git(f.home, "add", "-A");
    git(f.home, "commit", "-qm", "local commit");
    fs.writeFileSync(path.join(f.home, "dirty.txt"), "on top");
    const r = await f.mk().check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    const branches = archiveBranches(f.home);
    assert.strictEqual(branches.length, 1, `one archive branch for commit+edits, got ${branches.join(", ")}`);
    assert.strictEqual(git(f.home, "show", `${branches[0]}:committed.txt`).trim(), "committed work");
    assert.strictEqual(git(f.home, "show", `${branches[0]}:dirty.txt`).trim(), "on top");
    const d = checkUpdaterState(stateFileFor(f.home));
    assert.strictEqual(d.status, "WARN");
    assert.ok(d.detail.includes(branches[0]));
  });

  it("the archive branch is never deleted by later checks", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "local.txt"), "keep me");
    git(f.home, "add", "-A");
    git(f.home, "commit", "-qm", "local change");
    await f.mk().check();
    const branches = archiveBranches(f.home);
    assert.strictEqual(branches.length, 1);
    // Later checks (up-to-date and another update) never remove it.
    release(f.work, "0.3.0");
    const r = await f.mk().check();
    assert.strictEqual(r.status, "updated");
    const after = archiveBranches(f.home);
    assert.deepStrictEqual(after, branches, "the archive branch survives later updates");
    assert.strictEqual(git(f.home, "show", `${after[0]}:local.txt`).trim(), "keep me");
  });

  it("the correction is audited in the archive log next to the state file", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "dirty.txt"), "audit me");
    await f.mk().check();
    const logFile = stateFileFor(f.home).replace(/\.json$/, "-archive.log");
    assert.ok(fs.existsSync(logFile), `archive log written at ${logFile}`);
    const log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /archive\/live-/);
  });
});
