// v0.7.7 release blockers in the updater (lead brief, round 5):
//   - stale `abt-staged-*` scratch (the #113 per-run TMPDIR of a staged build)
//     left by a killed process is swept at the start of every check — only
//     that exact prefix, only folders, only past a safe age;
//   - runtime.pin holds the workspace at EXACTLY the pinned version: below
//     it, the pin tag is staged (never the newest); never above it; at it,
//     nothing; a pin with no release tag stages nothing and is told once;
//   - a forced check (the owner asking) may retry a capped tag; it does not
//     reset the count, so automatic checks stay capped;
//   - firstFailingLine reads "npm ERR!" lines, prefers a real error over an
//     `npm warn`, and is taken from the FULL output, not the tail-capped copy;
//   - staged output that reaches a broadcast, the state file or the saved log
//     goes through the journal's own redact().
// Every test here was written first and seen failing on the code before the
// fix (the report lists the before/after lines), except the forced-check one,
// which pins the behaviour the corrected comment now describes.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireCjs = createRequire(import.meta.url);
const updater = requireCjs(path.join(root, "extension", "updater.js")) as {
  Updater: new (o: Record<string, unknown>) => any;
  firstFailingLine: (output: string) => string | null;
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

/** An origin with release tags v0.1.0 .. v<newest>; the home clone is at v0.1.0. */
function fixture(versions = ["0.1.0", "0.2.0", "0.3.0"]) {
  const base = mkdtemp("ab-v077-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  for (const v of versions) {
    fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version: v }));
    git(work, "add", "-A");
    git(work, "commit", "-qm", `release ${v}`);
    git(work, "tag", `v${v}`);
  }
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "main", origin, home);
  git(home, "reset", "-q", "--hard", "v0.1.0");
  return { base, home };
}

const version = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;

/** An updater with an injected (real child process) build; extra options override. */
function mk(home: string, extra: Record<string, unknown> = {}) {
  const broadcasts: string[] = [];
  const u = new updater.Updater({
    home,
    build: [[process.execPath, ["-e", "process.exit(0)"]]],
    log: () => {},
    isIdle: () => true,
    installVsix: async () => {},
    promptReload: async () => {},
    announce: () => {},
    broadcast: (t: string) => broadcasts.push(t),
    intervalMs: 10_000_000,
    stagedRunTimeoutMs: 20000,
    ...extra,
  });
  return { u, broadcasts };
}

describe("v0.7.7: stale staged-build scratch is swept at the start of each check", () => {
  it("removes old abt-staged-<6 chars> folders beside the staging folder and nothing else", async () => {
    const f = fixture(["0.1.0"]);
    const { u } = mk(f.home);
    const parent = path.dirname(u.staging);
    const old = Date.now() / 1000 - 24 * 3600;
    const mkdirAged = (name: string, aged: boolean) => {
      const p = path.join(parent, name);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "x"), "scratch");
      if (aged) fs.utimesSync(p, old, old);
      return p;
    };
    const stale = mkdirAged("abt-staged-Ab12Cd", true);
    const fresh = mkdirAged("abt-staged-Zz99Yy", false);
    const otherPrefix = mkdirAged("abt-stagedX-Ab12Cd", true);
    const longer = mkdirAged("abt-staged-Ab12Cd-keep", true);
    const unrelated = mkdirAged("other-Ab12Cd", true);
    const file = path.join(parent, "abt-staged-File01");
    fs.writeFileSync(file, "not a folder");
    fs.utimesSync(file, old, old);
    const r = await u.check();
    assert.strictEqual(r.status, "up-to-date", JSON.stringify(r));
    assert.ok(!fs.existsSync(stale), "the stale abt-staged-* folder is swept");
    for (const kept of [fresh, otherPrefix, longer, unrelated, file]) {
      assert.ok(fs.existsSync(kept), `kept: ${path.basename(kept)}`);
    }
  }, 60000);
});

describe("v0.7.7: runtime.pin holds the workspace at exactly the pinned version", () => {
  it("installed below the pin: stages the pin tag, not the newest", async () => {
    const f = fixture();
    const { u } = mk(f.home, { policy: { runtime: { pin: "0.2.0" }, updates: {} } });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.strictEqual(r.to, "v0.2.0", "the pin tag was staged, not v0.3.0");
    assert.strictEqual(version(f.home), "0.2.0");
    // At the pin now: the next check does nothing.
    const r2 = await u.check();
    assert.strictEqual(r2.status, "pinned", JSON.stringify(r2));
    assert.strictEqual(version(f.home), "0.2.0", "never staged above the pin");
  }, 120000);

  it("installed at the pin: nothing is staged, even with newer tags", async () => {
    const f = fixture();
    let ran = 0;
    const { u } = mk(f.home, { policy: { runtime: { pin: "0.1.0" }, updates: {} }, runOverride: async () => { ran++; return ""; } });
    const r = await u.check();
    assert.strictEqual(r.status, "pinned", JSON.stringify(r));
    assert.strictEqual(ran, 0, "no staged step ran");
    assert.strictEqual(version(f.home), "0.1.0");
  }, 60000);

  it("a pin with no release tag stages nothing and is reported once", async () => {
    const f = fixture();
    let ran = 0;
    const stateFile = path.join(f.base, "state-pin.json");
    const { u, broadcasts } = mk(f.home, { stateFile, policy: { runtime: { pin: "0.5.0" }, updates: {} }, runOverride: async () => { ran++; return ""; } });
    const r = await u.check();
    assert.strictEqual(r.status, "pin-missing", JSON.stringify(r));
    assert.strictEqual(r.pin, "0.5.0");
    assert.strictEqual(ran, 0, "nothing staged");
    assert.strictEqual(version(f.home), "0.1.0");
    const r2 = await u.check();
    assert.strictEqual(r2.status, "pin-missing");
    const told = broadcasts.filter((b) => /v0\.5\.0/.test(b));
    assert.strictEqual(told.length, 1, `told once: ${JSON.stringify(broadcasts)}`);
    assert.match(JSON.parse(fs.readFileSync(stateFile, "utf8")).reason, /runtime\.pin 0\.5\.0/);
  }, 60000);

  // v0.7.7 round 6 (review, LOW): installed ABOVE the pin (installed before
  // the pin was set) had the status "pinned", whose palette message ("Newest
  // release X is above the pin") is wrong for that case.
  it("installed above the pin: its own status (above-pin), nothing staged, never downgraded", async () => {
    const f = fixture();
    git(f.home, "reset", "-q", "--hard", "v0.3.0");
    let ran = 0;
    const stateFile = path.join(f.base, "state-above.json");
    const { u } = mk(f.home, { stateFile, policy: { runtime: { pin: "0.2.0" }, updates: {} }, runOverride: async () => { ran++; return ""; } });
    const r = await u.check();
    assert.strictEqual(r.status, "above-pin", JSON.stringify(r));
    assert.strictEqual(r.current, "0.3.0");
    assert.strictEqual(r.pin, "0.2.0");
    assert.strictEqual(ran, 0, "nothing staged");
    assert.strictEqual(version(f.home), "0.3.0", "never downgraded");
  }, 60000);

  it("a forced check (the owner asking) retries a capped tag without resetting its count", async () => {
    const f = fixture(["0.1.0", "0.2.0"]);
    let runs = 0;
    const { u } = mk(f.home, { maxStagingAttempts: 1, runOverride: async () => { runs++; throw new Error("planned failure"); } });
    assert.strictEqual((await u.check()).status, "staging-failed");
    assert.strictEqual((await u.check()).status, "staging-capped");
    const forced = await u.check({ force: true });
    assert.strictEqual(forced.status, "staging-failed", `the forced check retried: ${JSON.stringify(forced)}`);
    assert.strictEqual(forced.attempts, 2, "the count was not reset by the forced check");
    assert.strictEqual(runs, 2);
    assert.strictEqual((await u.check()).status, "staging-capped", "automatic checks stay capped");
  }, 120000);
});

describe("v0.7.7: firstFailingLine", () => {
  it("matches an npm ERR! line (no word boundary after the '!')", () => {
    assert.strictEqual(updater.firstFailingLine("> setup\nnpm ERR! code ELIFECYCLE\nnpm ERR! errno 2"), "npm ERR! code ELIFECYCLE");
  });
  it("prefers a real error line over an npm warn line", () => {
    assert.strictEqual(
      updater.firstFailingLine("npm warn deprecated old@1.0.0: this failed upstream\nError: Cannot find module 'x'"),
      "Error: Cannot find module 'x'",
    );
  });
  it("is taken from the full output, not the tail-capped copy", async () => {
    const f = fixture(["0.1.0", "0.2.0"]);
    const script = "console.log('not ok 1 - the early failure'); for (let i = 0; i < 400; i++) console.log('filler ' + i); process.exit(1)";
    const { u, broadcasts } = mk(f.home, { build: [[process.execPath, ["-e", script]]] });
    const r = await u.check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
    assert.match(r.error, /not ok 1 - the early failure/, r.error);
    assert.ok(broadcasts.some((b) => /not ok 1 - the early failure/.test(b)), JSON.stringify(broadcasts));
  }, 60000);
});

describe("v0.7.7: staged output is redacted with the journal's redact()", () => {
  it("a token in the failing line never reaches the broadcast, the state file or the saved log", async () => {
    const f = fixture(["0.1.0", "0.2.0"]);
    const token = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const stateFile = path.join(f.base, "state-redact.json");
    const script = `console.error('Error: auth refused for ${token}'); process.exit(1)`;
    const { u, broadcasts } = mk(f.home, { stateFile, build: [[process.execPath, ["-e", script]]] });
    const r = await u.check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
    assert.ok(!r.error.includes(token), `result: ${r.error}`);
    assert.match(r.error, /sk-\[REDACTED\]/);
    assert.ok(broadcasts.length > 0 && broadcasts.every((b) => !b.includes(token)), JSON.stringify(broadcasts));
    assert.ok(broadcasts.some((b) => /sk-\[REDACTED\]/.test(b)));
    const state = fs.readFileSync(stateFile, "utf8");
    assert.ok(!state.includes(token), state);
    const logs = fs.readdirSync(path.dirname(stateFile)).filter((n) => n.startsWith("staging-run-"));
    assert.ok(logs.length > 0);
    for (const l of logs) assert.ok(!fs.readFileSync(path.join(path.dirname(stateFile), l), "utf8").includes(token), "saved log redacted");
  }, 60000);
});
