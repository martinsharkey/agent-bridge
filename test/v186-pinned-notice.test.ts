// #186: a pinned workspace hears about new releases. At the pin, with a newer
// tag out, the updater used to only log and return "pinned" — neither the lead
// nor the owner was told. Now it broadcasts
//   UPDATE AVAILABLE vX (pinned at vY; raise runtime.pin to accept)
// once per new tag, and the last tag told is recorded in the updater's state
// file so a window reload (a new Updater instance) does not repeat it — the
// same one-per-condition shape as _pinMissingTold for UPDATE NOT STAGED.
//
// Tests (from the issue, seen failing first):
//  1. at the pin with a newer tag: exactly one broadcast naming both versions;
//  2. the same tag again — including after a new Updater instance (a simulated
//     reload): no second broadcast;
//  3. a newer tag again: one more broadcast;
//  4. updates.paused: no fetch and no broadcast;
//  5. nothing is staged in any of these cases.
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
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

const pkg = (version: string) => JSON.stringify({ name: "agent-bridge", version, scripts: { setup: "node -e 0", test: "node -e 0" } });

/** An origin at v0.2.0 with a home clone held at v0.1.0 (the pin). */
function fixture() {
  const base = mkdtemp("ab-186-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  fs.writeFileSync(path.join(work, "package.json"), pkg("0.1.0"));
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "tag", "v0.1.0");
  fs.writeFileSync(path.join(work, "package.json"), pkg("0.2.0"));
  git(work, "commit", "-qam", "release 0.2.0");
  git(work, "tag", "v0.2.0");
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "main", origin, home);
  git(home, "reset", "-q", "--hard", "v0.1.0");
  return { base, origin, work, home };
}

/** A pinned updater at 0.1.0 whose broadcasts are recorded. */
function pinnedUpdater(f: { home: string }, broadcasts: string[], extra: Record<string, unknown> = {}) {
  return new updater.Updater({
    home: f.home,
    policy: { runtime: { pin: "0.1.0" }, updates: {} },
    runOverride: async () => { throw new Error("staging must not run while pinned at the newest allowed tag"); },
    log: () => {},
    isIdle: () => true,
    installVsix: async () => {},
    promptReload: async () => {},
    announce: () => {},
    broadcast: (t: string) => broadcasts.push(t),
    intervalMs: 10_000_000,
    ...extra,
  });
}

describe("#186: a pinned workspace is told once per new tag that a release exists", () => {
  it("at the pin with a newer tag: exactly one UPDATE AVAILABLE broadcast naming both versions", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    const u = pinnedUpdater(f, broadcasts);
    const r = await u.check();
    assert.strictEqual(r.status, "pinned", JSON.stringify(r));
    assert.strictEqual(broadcasts.length, 1, `exactly one broadcast, got ${JSON.stringify(broadcasts)}`);
    assert.match(broadcasts[0], /UPDATE AVAILABLE v0\.2\.0/, "the broadcast names the newer tag");
    assert.match(broadcasts[0], /pinned at v0\.1\.0/, "the broadcast names the pin");
    assert.match(broadcasts[0], /raise runtime\.pin to accept/, "the broadcast says how to accept it");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 60000);

  it("the same tag again — including after a new Updater instance (a simulated reload): no second broadcast", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    const u1 = pinnedUpdater(f, broadcasts);
    await u1.check();
    assert.strictEqual(broadcasts.length, 1, "the first check broadcast once");
    const r2 = await u1.check();
    assert.strictEqual(r2.status, "pinned", JSON.stringify(r2));
    assert.strictEqual(broadcasts.length, 1, `no second broadcast for the same tag, got ${JSON.stringify(broadcasts)}`);
    // A reload: a new Updater instance over the same home (and state file).
    const u2 = pinnedUpdater(f, broadcasts);
    const r3 = await u2.check();
    assert.strictEqual(r3.status, "pinned", JSON.stringify(r3));
    assert.strictEqual(broadcasts.length, 1, `a reloaded updater does not repeat the tag, got ${JSON.stringify(broadcasts)}`);
    assert.ok(!fs.existsSync(u1.staging), "nothing was staged");
  }, 120000);

  it("a newer tag again: one more broadcast", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    const u = pinnedUpdater(f, broadcasts);
    await u.check();
    assert.strictEqual(broadcasts.length, 1, "one broadcast for v0.2.0");
    fs.writeFileSync(path.join(f.work, "package.json"), pkg("0.3.0"));
    git(f.work, "commit", "-qam", "release 0.3.0");
    git(f.work, "tag", "v0.3.0");
    git(f.work, "push", "-q", "--tags", "origin", "HEAD:main");
    const r = await u.check();
    assert.strictEqual(r.status, "pinned", JSON.stringify(r));
    assert.strictEqual(broadcasts.length, 2, `one more broadcast for the newer tag, got ${JSON.stringify(broadcasts)}`);
    assert.match(broadcasts[1], /UPDATE AVAILABLE v0\.3\.0/, "the second broadcast names the newer tag");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 120000);

  it("updates.paused: no fetch and no broadcast", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    let ran = false;
    const u = new updater.Updater({
      home: f.home,
      policy: { runtime: { pin: "0.1.0" }, updates: { paused: true } },
      runOverride: async () => { ran = true; return ""; },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: (t: string) => broadcasts.push(t),
      intervalMs: 10_000_000,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updates-paused", JSON.stringify(r));
    assert.strictEqual(ran, false, "no command ran — not even the fetch (runOverride sees every command the updater runs)");
    assert.strictEqual(broadcasts.length, 0, `no broadcast while paused, got ${JSON.stringify(broadcasts)}`);
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 60000);

  it("nothing is staged in any of these cases: no staged build step ever runs", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    let staged = 0;
    const u = pinnedUpdater(f, broadcasts, { runOverride: async () => { staged++; return ""; } });
    const r = await u.check();
    assert.strictEqual(r.status, "pinned", JSON.stringify(r));
    assert.strictEqual(staged, 0, "no staged step ran (only git fetch/tag reads)");
    assert.ok(!fs.existsSync(u.staging), "no staging folder exists");
    assert.ok(!fs.existsSync(u.previous), "no previous folder exists");
  }, 60000);
});
