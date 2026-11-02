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
const { Updater, compareVersions, latestReleaseTag, parseVersion } = require(path.join(root, "extension", "updater.js"));

describe("updater version logic", () => {
  it("parses and compares semver tags", () => {
    assert.deepStrictEqual(parseVersion("v1.2.3"), [1, 2, 3]);
    assert.strictEqual(parseVersion("v1.2"), null);
    assert.ok(compareVersions("v0.10.0", "0.9.9") > 0);
    assert.strictEqual(compareVersions("v1.0.0", "1.0.0"), 0);
  });
  it("picks the highest release tag and ignores non-release tags", () => {
    assert.strictEqual(latestReleaseTag(["v0.2.0", "v0.10.1", "v0.9.0", "latest", "v1.0.0-rc1"]), "v0.10.1");
    assert.strictEqual(latestReleaseTag(["foo"]), null);
  });
});

// A real git origin with release tags; "home" is a clone of it.
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
function release(work: string, version: string, extra: Record<string, string> = {}) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(work, f), c);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function fixture() {
  const base = mkdtemp("ab-upd-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  const events: string[] = [];
  const mk = (build: Array<[string, string[]]>) =>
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
const failing: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(1)"]]];

describe("updater against a real git origin", () => {
  it("reports up-to-date when no newer tag exists", async () => {
    const f = fixture();
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "up-to-date");
    assert.deepStrictEqual(f.events, []);
  });

  it("stages, swaps in a newer tag, reinstalls the VSIX, announces and prompts reload", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home + "-previous", "package.json"), "utf8")).version, "0.1.0");
    assert.deepStrictEqual(f.events, ["install vsix 0.2.0", "announce 0.1.0->v0.2.0", "reload v0.2.0"]);
  });

  it("ignores untagged commits on main", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.work, "wip.txt"), "unreleased");
    git(f.work, "add", "-A"); git(f.work, "commit", "-qm", "wip"); git(f.work, "push", "-q", "origin", "HEAD:main");
    assert.strictEqual((await f.mk(ok).check()).status, "up-to-date");
  });

  it("keeps the current version when the staged build or tests fail", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(failing).check();
    assert.strictEqual(r.status, "staging-failed");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.ok(!fs.existsSync(f.home + "-staging"));
    assert.deepStrictEqual(f.events, []);
  });

  it("refuses a tag whose package.json version does not match", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.2.0" }));
    git(f.work, "add", "-A"); git(f.work, "commit", "-qm", "x"); git(f.work, "tag", "v0.3.0"); git(f.work, "push", "-q", "--tags", "origin", "HEAD:main");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "error");
    assert.match(r.error, /must match/);
  });

  it("rolls back to the previous version", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const u = f.mk(ok);
    await u.check();
    const r = await u.rollback();
    assert.strictEqual(r.status, "rolled-back");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
  });

  // --- F2: the updater keeps a real clone ---

  // #69 (v0.6.7) supersedes the F2 refusal: a diverged live install is
  // corrected — archived to archive/live-<ts>, reset, updated — not refused.
  // The full contract is covered by test/v067-diverged-install.test.ts; these
  // two keep the F2 fixture coverage of the divergence detection itself.
  it("archives a live clone with uncommitted changes and updates anyway (#69)", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "local-edit.txt"), "dirty");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    const branches = git(f.home, "branch", "--list", "archive/live-*").trim().split("\n").filter(Boolean);
    assert.strictEqual(branches.length, 1, `one archive branch, got ${branches.join(", ")}`);
    assert.strictEqual(git(f.home, "show", `${branches[0]}:local-edit.txt`).trim(), "dirty");
  });

  it("archives a live clone with local commits not on origin/main and updates anyway (#69)", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.writeFileSync(path.join(f.home, "local.txt"), "local commit");
    git(f.home, "add", "-A");
    git(f.home, "commit", "-qm", "local work");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    const branches = git(f.home, "branch", "--list", "archive/live-*").trim().split("\n").filter(Boolean);
    assert.strictEqual(branches.length, 1, `one archive branch, got ${branches.join(", ")}`);
    assert.strictEqual(git(f.home, "show", `${branches[0]}:local.txt`).trim(), "local commit");
  });

  it("refuses a tag whose commit is not on origin/main", async () => {
    const f = fixture();
    // Orphan commit tagged as a release and pushed as a tag only.
    git(f.work, "checkout", "-q", "--orphan", "orphan");
    fs.rmSync(path.join(f.work, "package.json"), { force: true });
    fs.rmSync(path.join(f.work, "extension"), { recursive: true, force: true });
    fs.writeFileSync(path.join(f.work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.9.0" }));
    fs.mkdirSync(path.join(f.work, "extension"), { recursive: true });
    fs.writeFileSync(path.join(f.work, "extension", "agent-bridge.vsix"), "vsix 0.9.0");
    git(f.work, "add", "-A");
    git(f.work, "commit", "-qm", "orphan release");
    git(f.work, "tag", "v0.9.0");
    git(f.work, "push", "-q", "origin", "v0.9.0");
    git(f.work, "checkout", "-q", "main");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "tag-not-on-main");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.1.0");
    assert.ok(!fs.existsSync(f.home + "-staging"));
    assert.deepStrictEqual(f.events, []);
  });

  it("after update the live clone is a full clone on branch main tracking origin/main", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(git(f.home, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    assert.strictEqual(git(f.home, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").trim(), "origin/main");
    assert.strictEqual(git(f.home, "rev-parse", "--is-shallow-repository").trim(), "false");
    assert.strictEqual(git(f.home, "config", "--get", "remote.origin.fetch").trim(), "+refs/heads/*:refs/remotes/origin/*");
    // A plain fetch (no refspec args) brings all branches.
    git(f.home, "fetch", "--quiet");
    assert.ok(git(f.home, "branch", "-r").includes("origin/main"));
  });

  it("check() repairs a narrow fetch refspec from an older install", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    git(f.home, "config", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.strictEqual(git(f.home, "config", "--get", "remote.origin.fetch").trim(), "+refs/heads/*:refs/remotes/origin/*");
  });
});

// --- E (v0.6.0): recovery, rename-aside, alerts, no-prompt reload -------------

describe("updater recovery and no-prompt reload (E, #30/#31)", () => {
  it("a locked staging folder (rmSync throws EPERM) still updates via rename-aside, and older aside copies are swept", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // Older renamed-aside copies, and a locked staging folder left by a failed run.
    fs.mkdirSync(f.home + "-staging", { recursive: true });
    fs.writeFileSync(path.join(f.home + "-staging", "half-built.txt"), "x");
    // v0.7.0 Part 2 (#54): the asides are bounded, oldest swept first, at most
    // N (default 3) kept — so seed three older ones and expect only the newest
    // of them to survive alongside the new one.
    const asideOld = f.home + "-staging-aside-2026-01-01T00-00-00-000Z";
    fs.mkdirSync(asideOld, { recursive: true });
    fs.mkdirSync(f.home + "-staging-aside-2026-01-02T00-00-00-000Z", { recursive: true });
    fs.mkdirSync(f.home + "-staging-aside-2026-01-03T00-00-00-000Z", { recursive: true });
    const eperm = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    let calls = 0;
    const rm = (dir: string, opts: object) => {
      // The locked staging folder can never be deleted; aside copies can.
      if (String(dir) === f.home + "-staging" && !/aside-/.test(String(dir))) { calls++; throw eperm; }
      fs.rmSync(dir, opts);
    };
    const events: string[] = [];
    const broadcasts: string[] = [];
    const u = new Updater({
      home: f.home,
      build: ok,
      log: () => {},
      isIdle: () => true,
      rm,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`prompt ${v}`); },
      reload: async (v: string) => { events.push(`reload ${v}`); },
      announce: () => {},
      broadcast: (text: string, subject: string) => { broadcasts.push(`${subject}: ${text}`); },
    } as any);
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(calls > 0, "the injected rmSync threw EPERM and was exercised");
    // The update completed with no intervention, on a fresh staging clone.
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0");
    assert.ok(fs.existsSync(f.home + "-previous"), "previous kept for rollback");
    // An aside copy exists for the locked folder (renamed aside at least once).
    const asides = fs.readdirSync(path.dirname(f.home)).filter((d) => d.includes("aside-"));
    assert.ok(asides.length >= 1, `expected a renamed-aside folder, got ${asides.join(", ")}`);
    // v0.7.0 Part 2 (#54): the asides stay BOUNDED — oldest swept first, at
    // most the configured limit (default 3) kept. The oldest seeded aside is
    // gone; the bound holds after the check.
    assert.ok(!fs.existsSync(asideOld), "oldest aside copy swept on the check");
    assert.ok(asides.length <= 3, `at most N asides survive, got ${asides.join(", ")}`);
    // UPDATE APPLIED was broadcast, and the window reloaded without a prompt.
    assert.ok(broadcasts.some((b) => /update: UPDATE APPLIED v0\.2\.0/.test(b)), JSON.stringify(broadcasts));
    assert.ok(events.some((e) => e === "reload v0.2.0"), JSON.stringify(events));
    assert.ok(!events.some((e) => e.startsWith("prompt")), "no prompt when idle");
  });

  // G (v0.6.2, opstrading/Windows 2026-10-26): a handle inside VS Code's own
  // process tree survives a window reload, so rmSync fails with EPERM on EVERY
  // call inside VS Code, while renameSync still succeeds and a plain Node
  // outside VS Code can delete the folder. The updater must complete the
  // update via rename-aside anyway, and later checks must keep logging the
  // undeletable aside folders without ever failing or blocking.
  it("rmSync EPERM on every call (VS Code holds the handle): the update completes via rename-aside, and later checks only log, never fail", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // A staging folder from the previous run, held by a handle inside VS Code's
    // own process tree that survived the window reload (opstrading, Windows).
    fs.mkdirSync(f.home + "-staging", { recursive: true });
    fs.writeFileSync(path.join(f.home + "-staging", "locked-by-vscode.txt"), "x");
    const eperm = Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" });
    let rmCalls = 0;
    const rm = (dir: string, opts: object) => {
      rmCalls++; // EVERY rmSync call throws, as inside VS Code on Windows.
      throw eperm;
    };
    const logs: string[] = [];
    const events: string[] = [];
    const u = new Updater({
      home: f.home,
      build: ok,
      log: (m: string) => logs.push(m),
      isIdle: () => true,
      rm,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`prompt ${v}`); },
      reload: async (v: string) => { events.push(`reload ${v}`); },
      announce: () => {},
      broadcast: () => {},
    } as any);
    const r1 = await u.check();
    assert.strictEqual(r1.status, "updated", JSON.stringify(r1));
    assert.ok(rmCalls > 0, "the injected rmSync threw EPERM on every call");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0", "the swap happened anyway (rename still works)");
    // rename-aside was used for what rmSync could not delete: aside folders exist.
    let asides = fs.readdirSync(path.dirname(f.home)).filter((d) => d.includes("aside-"));
    assert.ok(asides.length >= 1, `expected renamed-aside folder(s), got ${asides.join(", ")}`);
    // The update reported itself and the window reloaded (idle) despite EPERM.
    assert.ok(events.some((e) => e === "reload v0.2.0"), JSON.stringify(events));
    // Later checks keep logging the undeletable aside folders, never failing.
    const r2 = await u.check();
    assert.notStrictEqual(r2.status, "error", JSON.stringify(r2));
    asides = fs.readdirSync(path.dirname(f.home)).filter((d) => d.includes("aside-"));
    assert.ok(asides.length >= 1, "the aside folders are still there (rmSync always EPERM)");
    assert.ok(logs.some((m) => /renamed aside/.test(m)), "each attempt logs the rename-aside");
  });

  it("retries follow the injected backoff, then the normal interval", async () => {
    const f = fixture();
    const backoffMs = [10, 20, 40];
    const u = new Updater({
      home: f.home, build: ok, log: () => {}, isIdle: () => true,
      installVsix: async () => {}, promptReload: async () => {}, announce: () => {},
      backoffMs, intervalMs: 600000,
    } as any);
    // Failure states driven through recordResult, the same path check() uses.
    u.recordResult({ status: "staging-failed", latest: "v9.9.9" });
    assert.strictEqual(u.delayAfter({ status: "staging-failed" }), 10, "first failure -> first backoff delay");
    u.recordResult({ status: "staging-failed", latest: "v9.9.9" });
    assert.strictEqual(u.delayAfter({ status: "staging-failed" }), 20, "second failure -> second backoff delay");
    u.recordResult({ status: "staging-failed", latest: "v9.9.9" });
    assert.strictEqual(u.delayAfter({ status: "staging-failed" }), 40, "third failure -> third backoff delay");
    u.recordResult({ status: "staging-failed", latest: "v9.9.9" });
    assert.strictEqual(u.delayAfter({ status: "staging-failed" }), 40, "backoff capped at the last delay");
    assert.strictEqual(u.delayAfter({ status: "up-to-date" }), 600000, "success -> normal interval");
    u.recordResult({ status: "up-to-date" });
    u.recordResult({ status: "staging-failed", latest: "v9.9.9" });
    assert.strictEqual(u.delayAfter({ status: "staging-failed" }), 10, "a success resets the backoff");
  });

  it("broadcasts UPDATE FAILED once per failure kind per version, and records state the doctor reads", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const broadcasts: string[] = [];
    const stateFile = path.join(path.dirname(f.home), ".upd-state-test.json");
    const u = new Updater({
      home: f.home, build: failing, log: () => {}, isIdle: () => true,
      stateFile,
      installVsix: async () => {}, promptReload: async () => {}, announce: () => {},
      broadcast: (text: string, subject: string) => { broadcasts.push(`${subject}: ${text}`); },
    } as any);
    const r1 = await u.check();
    assert.strictEqual(r1.status, "staging-failed");
    await u.check();
    await u.check();
    const failed = broadcasts.filter((b) => b.includes("UPDATE FAILED"));
    assert.strictEqual(failed.length, 1, `one UPDATE FAILED broadcast, got ${JSON.stringify(broadcasts)}`);
    assert.match(failed[0], /v0\.2\.0/);
    // A different failure kind for the same version alerts again, once each.
    u.alerted.clear();
    u.recordResult({ status: "deferred-busy", latest: "v0.2.0" });
    u.recordResult({ status: "deferred-busy", latest: "v0.2.0" });
    const deferred = broadcasts.filter((b) => b.includes("UPDATE DEFERRED"));
    assert.strictEqual(deferred.length, 1, `one UPDATE DEFERRED broadcast, got ${JSON.stringify(broadcasts)}`);
    // The state file records the last failure and the doctor check reads it.
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.strictEqual(st.result, "WARN");
    assert.strictEqual(st.status, "deferred-busy");
    assert.ok(st.reason.length > 0);
    const doctorMod = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    const check = doctorMod.checkUpdaterState(stateFile);
    assert.strictEqual(check.status, "WARN");
    assert.match(check.detail, /deferred-busy/);
  });

  it("a half-built staging folder left from a deferred run is removed on the next check", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    fs.mkdirSync(f.home + "-staging", { recursive: true });
    fs.writeFileSync(path.join(f.home + "-staging", "half-built.txt"), "x");
    const r = await f.mk(ok).check();
    assert.strictEqual(r.status, "updated");
    assert.ok(!fs.existsSync(f.home + "-staging"), "half-built staging removed");
  });

  it("a busy host defers, then reloads after the task completes (no prompt)", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    let idle = false;
    const events: string[] = [];
    const broadcasts: string[] = [];
    const u = new Updater({
      home: f.home, build: ok, log: () => {},
      isIdle: () => idle,
      pollMs: 5, deferLimit: 50,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`prompt ${v}`); },
      reload: async (v: string) => { events.push(`reload ${v}`); },
      announce: () => {},
      broadcast: (text: string, subject: string) => { broadcasts.push(`${subject}: ${text}`); },
    } as any);
    // The task ends shortly after the swap: first waitIdle (before swap) is busy
    // -> defer; the deferred broadcast fires once.
    setTimeout(() => { idle = true; }, 30);
    const r = await u.check();
    // Either deferred (task still open at the pre-swap wait) or updated with a
    // reload after the task completed; both must end with no prompt.
    assert.ok(r.status === "updated" || r.status === "deferred-busy", JSON.stringify(r));
    if (r.status === "deferred-busy") {
      assert.ok(broadcasts.some((b) => /UPDATE DEFERRED v0\.2\.0/.test(b)), JSON.stringify(broadcasts));
      // The next check, after the task completed, swaps in and reloads.
      const r2 = await u.check();
      assert.strictEqual(r2.status, "updated");
      assert.ok(events.some((e) => e === "reload v0.2.0"), JSON.stringify(events));
    } else {
      assert.ok(events.some((e) => e === "reload v0.2.0"), JSON.stringify(events));
    }
    assert.ok(!events.some((e) => e.startsWith("prompt")), "no prompt");
    assert.ok(broadcasts.some((b) => /UPDATE APPLIED v0\.2\.0/.test(b)), JSON.stringify(broadcasts));
  });

  it("with confirmReload true the prompt is used instead of a silent reload", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const events: string[] = [];
    const u = new Updater({
      home: f.home, build: ok, log: () => {}, isIdle: () => true,
      confirmReload: true,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`prompt ${v}`); },
      reload: async (v: string) => { events.push(`reload ${v}`); },
      announce: () => {},
      broadcast: () => {},
    } as any);
    const r = await u.check();
    assert.strictEqual(r.status, "updated");
    assert.ok(events.some((e) => e === "prompt v0.2.0"), JSON.stringify(events));
    assert.ok(!events.some((e) => e.startsWith("reload ")), "no silent reload when confirmReload is set");
  });
});
