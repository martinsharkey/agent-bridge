// #186 Part 2 (review of 6bca86f): pinnedToldTag must survive records that
// are NOT the pinned check. writeState REPLACES the whole state file, and only
// _stagedRecord and stagingAttempts were carried over — so a fetch failure, a
// lock skip, or an updates-paused record written between two pinned checks
// dropped pinnedToldTag, and the next pinned check broadcast UPDATE AVAILABLE
// again for the same tag. A laptop that goes offline daily would repeat the
// notice daily. Now the last told tag rides on the Updater in memory, is
// loaded from the state file once per check, and is spread into every record,
// the same carry pattern as stagingAttempts.
//
// Tests (from the review, seen failing first on 6bca86f):
//  1. a pinned check with a newer tag vX gives one broadcast;
//  2. a check that writes a DIFFERENT record — a fetch failure while offline —
//     rewrites the state file without touching the tag;
//  3. another pinned check with the same vX, on a NEW Updater instance (a
//     simulated reload), gives no second broadcast.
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
  const base = mkdtemp("ab-186p2-");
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

describe("#186 part 2: pinnedToldTag survives records written between pinned checks", () => {
  it("a fetch failure between two pinned checks does not make the second one repeat the notice (new Updater instance too)", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    // 1. A pinned check with newer tag v0.2.0: exactly one broadcast.
    const u1 = pinnedUpdater(f, broadcasts);
    const r1 = await u1.check();
    assert.strictEqual(r1.status, "pinned", JSON.stringify(r1));
    assert.strictEqual(broadcasts.length, 1, `exactly one broadcast, got ${JSON.stringify(broadcasts)}`);
    assert.match(broadcasts[0], /UPDATE AVAILABLE v0\.2\.0/, "the broadcast names the newer tag");

    // 2. A check that writes a different record: the fetch fails (offline —
    //    origin points at a remote that is not there). The failure surfaces as
    //    status "error" and is recorded in the same state file.
    const remoteUrl = git(f.home, "remote", "get-url", "origin").trim();
    git(f.home, "remote", "set-url", "origin", path.join(f.base, "no-such-remote.git"));
    const offline = pinnedUpdater(f, broadcasts);
    const r2 = await offline.check();
    assert.strictEqual(r2.status, "error", `the offline check failed as expected, got ${JSON.stringify(r2)}`);
    git(f.home, "remote", "set-url", "origin", remoteUrl); // back online
    // The failed fetch has its OWN one-per-condition notice (UPDATE FAILED,
    // from recordResult) — that is fine; what must not happen is a second
    // UPDATE AVAILABLE for the pinned tag.
    assert.strictEqual(broadcasts.filter((t) => /UPDATE AVAILABLE/.test(t)).length, 1, `no second UPDATE AVAILABLE from the failed fetch, got ${JSON.stringify(broadcasts)}`);
    const state = JSON.parse(fs.readFileSync(offline.stateFile, "utf8"));
    assert.strictEqual(state.status, "error", "the state file now holds a different record");

    // 3. Another pinned check with the same v0.2.0 — on a NEW Updater
    //    instance (a simulated reload): no second broadcast.
    const u3 = pinnedUpdater(f, broadcasts);
    const r3 = await u3.check();
    assert.strictEqual(r3.status, "pinned", JSON.stringify(r3));
    assert.strictEqual(broadcasts.filter((t) => /UPDATE AVAILABLE/.test(t)).length, 1, `no second UPDATE AVAILABLE for the same tag after an intervening record, got ${JSON.stringify(broadcasts)}`);
    assert.ok(!fs.existsSync(u3.staging), "nothing was staged");
  }, 120000);

  it("an updates-paused record between two pinned checks does not make the second one repeat the notice (new Updater instance too)", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    // 1. A pinned check with newer tag v0.2.0: exactly one broadcast.
    const u1 = pinnedUpdater(f, broadcasts);
    const r1 = await u1.check();
    assert.strictEqual(r1.status, "pinned", JSON.stringify(r1));
    assert.strictEqual(broadcasts.length, 1, `exactly one broadcast, got ${JSON.stringify(broadcasts)}`);

    // 2. A check that writes a different record: updates.paused by policy.
    const paused = new updater.Updater({
      home: f.home,
      policy: { runtime: { pin: "0.1.0" }, updates: { paused: true } },
      runOverride: async () => { throw new Error("no command may run while paused"); },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: (t: string) => broadcasts.push(t),
      intervalMs: 10_000_000,
    });
    const r2 = await paused.check();
    assert.strictEqual(r2.status, "updates-paused", JSON.stringify(r2));
    assert.strictEqual(broadcasts.length, 1, "the paused check broadcasts nothing");
    const state = JSON.parse(fs.readFileSync(paused.stateFile, "utf8"));
    assert.strictEqual(state.status, "updates-paused", "the state file now holds a different record");

    // 3. Another pinned check with the same v0.2.0 — on a NEW Updater
    //    instance: no second broadcast.
    const u3 = pinnedUpdater(f, broadcasts);
    const r3 = await u3.check();
    assert.strictEqual(r3.status, "pinned", JSON.stringify(r3));
    assert.strictEqual(broadcasts.length, 1, `no second broadcast for the same tag after an intervening record, got ${JSON.stringify(broadcasts)}`);
    assert.ok(!fs.existsSync(u3.staging), "nothing was staged");
  }, 120000);
});
