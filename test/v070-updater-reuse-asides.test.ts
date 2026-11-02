// Part 2 of the v0.7.0 brief (v070-runner-log-updater, #54): the updater
// reuses a complete staged release instead of re-staging the same tag from
// scratch on every check, and the aside folders left by Windows EPERM locks
// stay bounded. Seen failing first: stagedComplete()/asideLimit/default
// aside logging did not exist; cleanDir always swept nothing beyond the
// first aside and logged every failed sweep on every check.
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
const { Updater, stagedComplete, asideFolders } = require(path.join(root, "extension", "updater.js"));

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
  const base = mkdtemp("ab-reuse-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  const logs: string[] = [];
  const mk = (o: Record<string, unknown> = {}) =>
    new Updater({
      home,
      build: [[process.execPath, ["-e", "process.exit(0)"]]],
      log: (m: string) => logs.push(m),
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      reload: async () => {},
      announce: () => {},
      broadcast: () => {},
      ...o,
    } as any);
  return { base, work, home, logs, mk };
}

describe("updater reuse and aside bounding (#54, v0.7.0 Part 2)", () => {
  it("a complete staged tag is reused: no clone, no delete, straight to the swap", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // First check: stage, build, but the seat is BUSY at the pre-swap wait, so
    // the staged clone is left complete at the target tag (deferred-busy).
    let idle = false;
    const u = f.mk({ pollMs: 5, deferLimit: 1, isIdle: () => idle });
    const r1 = await u.check();
    assert.strictEqual(r1.status, "deferred-busy", JSON.stringify(r1));
    assert.ok(fs.existsSync(u.staging), "the staged clone is left in place when deferred");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(u.staging, "package.json"), "utf8")).version, "0.2.0");
    // The state records the staged tests passing.
    const st = JSON.parse(fs.readFileSync(u.stateFile, "utf8"));
    assert.strictEqual(st.stagedTag, "v0.2.0", "the state records the staged, tested tag");

    // Second check: idle now. The staging folder already holds the target tag,
    // complete and verified — so NO re-clone (the staging folder's own files,
    // not a fresh clone, must survive: the mtime of a marker file proves it).
    // The marker must not make the staged tree dirty (a clean tree is part
    // of "complete"), so it is ignored through the clone's own exclude file
    // — untracked by git, still travelling with the reused folder.
    const marker = path.join(u.staging, "staged-marker.txt");
    fs.writeFileSync(marker, "from the first staging run");
    fs.appendFileSync(path.join(u.staging, ".git", "info", "exclude"), "/staged-marker.txt\n");
    idle = true;
    f.logs.length = 0;
    const r2 = await u.check();
    assert.strictEqual(r2.status, "updated", JSON.stringify(r2));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    assert.ok(f.logs.some((m) => /reusing the staged/.test(m)), `a reuse is logged, got ${JSON.stringify(f.logs)}`);
    // The marker travelled with the reused folder into the live install.
    assert.strictEqual(fs.readFileSync(path.join(f.home, "staged-marker.txt"), "utf8"), "from the first staging run", "the staged folder was reused, not re-cloned");
  });

  it("an incomplete staged tag (tests never passed there) is re-staged", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // A half-built staging folder with NO recorded staged tag in the state.
    fs.mkdirSync(f.home + "-staging", { recursive: true });
    fs.writeFileSync(path.join(f.home + "-staging", "half-built.txt"), "x");
    const u = f.mk();
    f.logs.length = 0;
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(!fs.existsSync(path.join(f.home, "half-built.txt")), "the half-built staging was deleted and re-cloned");
  });

  it("stagedComplete: the tag at HEAD, a clean tree, and a recorded passing run make a staging complete", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // Stage manually, exactly as apply() leaves it: cloned, reset to the tag, upstream set.
    const staging = f.home + "-staging";
    git(f.base, "clone", "-q", "--branch", "main", path.join(f.base, "origin.git"), staging);
    git(staging, "reset", "-q", "--hard", "v0.2.0");
    git(staging, "branch", "--set-upstream-to=origin/main", "main");
    assert.strictEqual(stagedComplete(staging, "v0.2.0", { stagedTag: "v0.2.0", stagedTestsPassed: true }), true);
    assert.strictEqual(stagedComplete(staging, "v0.2.0", { stagedTag: "v0.1.0", stagedTestsPassed: true }), false, "a recorded OLDER tag is not complete for this target");
    assert.strictEqual(stagedComplete(staging, "v0.2.0", { stagedTag: "v0.2.0", stagedTestsPassed: false }), false, "tests never passed there");
    assert.strictEqual(stagedComplete(staging, "v0.2.0", null), false, "no state recorded");
    // A dirty staged tree is not complete.
    fs.writeFileSync(path.join(staging, "dirty.txt"), "x");
    assert.strictEqual(stagedComplete(staging, "v0.2.0", { stagedTag: "v0.2.0", stagedTestsPassed: true }), false, "a dirty tree is not complete");
  });

  it("asideFolders: lists a base's aside copies oldest-first by name", () => {
    const tmp = mkdtemp("ab-asides-");
    for (const stamp of ["2026-01-03", "2026-01-01", "2026-01-02"]) {
      fs.mkdirSync(path.join(tmp, `staging-aside-${stamp}T00-00-00-000Z`), { recursive: true });
    }
    fs.mkdirSync(path.join(tmp, "unrelated"), { recursive: true });
    const names = asideFolders(tmp, "staging").map((p: string) => path.basename(p));
    assert.deepEqual(names, ["staging-aside-2026-01-01T00-00-00-000Z", "staging-aside-2026-01-02T00-00-00-000Z", "staging-aside-2026-01-03T00-00-00-000Z"]);
  });

  it("the aside folders stay within N (#142 (8): the staging default is now 1): oldest swept first, one log line per surviving failure", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // Five existing aside copies; rm always throws EPERM for two of them (the
    // newest), so after bounding only N remain and the two failures log ONCE
    // each, not once per check.
    const parent = path.dirname(f.home);
    const asideNames = [1, 2, 3, 4, 5].map((n) => `home-staging-aside-2026-01-0${n}T00-00-00-000Z`);
    for (const n of asideNames) fs.mkdirSync(path.join(parent, n), { recursive: true });
    const eperm = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    const rm = (dir: string, opts: object) => {
      // The oldest can never be deleted (the Windows lock); the rest can.
      if (dir.includes("aside-2026-01-01")) throw eperm;
      fs.rmSync(dir, opts);
    };
    const u = f.mk({ rm });
    await u.check();
    let asides = asideFolders(parent, "home-staging");
    // #142 (8): the bound is 1 by default now (the Windows PC's evidence:
    // keep at most one staging-aside folder). The locked OLDEST is kept (its
    // sweep failed with EPERM) and newer ones were swept instead.
    assert.ok(asides.length <= 1, `at most one aside survives (#142 (8)), got ${asides.length}`);
    assert.ok(fs.existsSync(path.join(parent, asideNames[0])), "the locked oldest aside is kept");
    // The EPERM log line appears once per folder: path and error code.
    const lines = f.logs.filter((m) => /aside-2026-01-01.*EPERM|EPERM.*aside-2026-01-01/.test(m));
    assert.strictEqual(lines.length, 1, `one log line for the locked aside folder, got ${JSON.stringify(lines)}`);
    // A second check does not log them again.
    f.logs.length = 0;
    await u.check();
    assert.strictEqual(f.logs.filter((m) => /EPERM/.test(m)).length, 0, `no repeated EPERM log on the next check, got ${JSON.stringify(f.logs)}`);
    asides = asideFolders(parent, "home-staging");
    assert.ok(asides.length <= 1, "still bounded after the second check");
  });

  it("doctor WARNs with the count of aside folders", async () => {
    const f = fixture();
    const parent = path.dirname(f.home);
    fs.mkdirSync(path.join(parent, "home-staging-aside-2026-01-01T00-00-00-000Z"), { recursive: true });
    fs.mkdirSync(path.join(parent, "home-staging-aside-2026-01-02T00-00-00-000Z"), { recursive: true });
    const doctorMod = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    const check = doctorMod.checkAsideFolders(f.home);
    assert.strictEqual(check.status, "WARN");
    assert.match(check.detail, /2/);
    assert.match(check.detail, /aside/);
    // Zero asides is OK, not a WARN.
    fs.rmSync(path.join(parent, "home-staging-aside-2026-01-01T00-00-00-000Z"), { recursive: true, force: true });
    fs.rmSync(path.join(parent, "home-staging-aside-2026-01-02T00-00-00-000Z"), { recursive: true, force: true });
    const okCheck = doctorMod.checkAsideFolders(f.home);
    assert.strictEqual(okCheck.status, "OK");
  });
});
