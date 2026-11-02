// #142 (owner rulings, 2026-11-01: "Your release process is killing my
// machines" and "You shouldn't be running tests on other machines. These are
// live machines writing code and being used for business.") — rewritten from
// the #100 smoke-suite tests, which are withdrawn: staging runs NO test of
// any kind. What this file now pins:
//   - no test command is spawned during staging (npm test never runs);
//   - a policy runtime.pin stages nothing past the pin;
//   - the retry cap (#142 (5)): a version that failed staging N times
//     (policy, default 3) is not retried until a newer tag appears or the
//     owner asks;
//   - the disk floor (#142 (6)): staging is refused when free disk is below
//     the floor (the free-space reader is injected), and the lead/owner are
//     told once;
//   - paused means no fetch (#142 (7)): policy updates.paused stops the
//     check before any fetch.
// Kept from #100 (still the contract): the staged build steps run at
// below-normal priority through os.setPriority, under the time cap, a
// failure never reads as a pass, and a priority that cannot be set is logged
// and the run carries on.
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireCjs = createRequire(import.meta.url);
const updater = requireCjs(path.join(root, "extension", "updater.js")) as {
  Updater: new (o: Record<string, unknown>) => any;
};
// #142 round 4: the real policy loader, the same one the doorbell hands the updater.
const policyMod = (await import(pathToFileURL(path.join(root, "extension", "policy.mjs")).href)) as {
  loadPolicy: (ws: string) => { present: boolean; policy?: any; error?: string };
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

/** An origin with a release newer than the home clone, updater-v065 style. */
function fixture() {
  const base = mkdtemp("ab-142-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.1.0", scripts: { setup: "node -e 0", test: "node -e 0" } }));
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "tag", "v0.1.0");
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.2.0", scripts: { setup: "node -e 0", test: "node -e 0" } }));
  git(work, "commit", "-qam", "release");
  git(work, "tag", "v0.2.0");
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "main", origin, home);
  git(home, "reset", "-q", "--hard", "v0.1.0");
  return { base, origin, home };
}

/** An updater whose staged build is real child processes (no runOverride). */
const realBuild = (f: { home: string }, build: Array<[string, string[]]>, extra: Record<string, unknown> = {}) =>
  new updater.Updater({
    home: f.home, build, log: () => {}, isIdle: () => true, installVsix: async () => {},
    promptReload: async () => {}, announce: () => {}, broadcast: () => {}, intervalMs: 10_000_000, stagedRunTimeoutMs: 20000, ...extra,
  });

describe("#142: staging runs no tests, honours policy, caps retries, respects the disk floor", () => {
  it("no test command is spawned during staging: the default build is setup only, and no step runs npm test", async () => {
    const f = fixture();
    const seen: Array<{ cmd: string; args: string[] }> = [];
    // The DEFAULT build (none injected) must hold no test step and no runner
    // invocation — the contract the owner's ruling pins. Inspected directly,
    // because a whole default-build run would also run the integrity check
    // (rightly) against this fixture's absent build outputs.
    const u = new updater.Updater({
      home: f.home,
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: () => {},
      intervalMs: 10_000_000,
    });
    const steps = (u as any).build as Array<[string, string[]]>;
    assert.ok(steps.length >= 1, "the default staged build has steps");
    for (const [cmd, args] of steps) {
      const line = `${cmd} ${args.join(" ")}`;
      assert.ok(!/\btest\b/.test(line), `no test command in the default staged build: ${line}`);
      assert.ok(!/AB_TEST_FILES|run-tests|--test/.test(line), `no runner invocation in the default staged build: ${line}`);
    }
    // And a whole staged run with a RECORDING override spawns no test command:
    // the injected build (a no-op node step, outputs not injected so the
    // integrity check is skipped for it) stands in for the real build.
    const u2 = new updater.Updater({
      home: f.home,
      build: [["node", ["-e", "process.exit(0)"]]],
      runOverride: async (cmd: string, args: string[], opts: any) => {
        seen.push({ cmd, args });
        return "";
      },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: () => {},
      intervalMs: 10_000_000,
    });
    const r = await u2.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    for (const s of seen) {
      const line = `${s.cmd} ${s.args.join(" ")}`;
      assert.ok(!/\btest\b/.test(line) && !/run-tests/.test(line), `staging spawned a test command: ${line}`);
    }
  }, 120000);

  it("a pin stages nothing: a newest tag above the policy runtime.pin is not staged", async () => {
    const f = fixture();
    let staged = false;
    const u = new updater.Updater({
      home: f.home,
      policy: { runtime: { pin: "0.1.0" }, updates: {} },
      runOverride: async () => { staged = true; return ""; },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: () => {},
      intervalMs: 10_000_000,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "pinned", JSON.stringify(r));
    assert.strictEqual(r.pin, "0.1.0", "the result names the pin");
    assert.strictEqual(staged, false, "no staged step ran");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 60000);

  it("the retry cap: after N failed stagings (default 3) the tag is not retried; a newer tag is", async () => {
    const f = fixture();
    // A build that always fails, through the recording override.
    let runs = 0;
    const failer = new updater.Updater({
      home: f.home,
      runOverride: async () => { runs++; throw new Error("staged build failed (planned)"); },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: () => {},
      intervalMs: 10_000_000,
    });
    assert.strictEqual(failer.maxStagingAttempts, 3, "the default retry cap is 3 (#142 (5))");
    for (let i = 1; i <= 3; i++) {
      const r = await failer.check();
      assert.strictEqual(r.status, "staging-failed", `attempt ${i} fails and is counted (got ${JSON.stringify(r)})`);
      assert.strictEqual(r.attempts, i, `the result names the attempt count (${i})`);
    }
    // The cap: the fourth check does not stage at all.
    const r4 = await failer.check();
    assert.strictEqual(r4.status, "staging-capped", JSON.stringify(r4));
    assert.strictEqual(r4.attempts, 3, "the capped result names the attempt count at the cap");
    // A NEWER tag resets nothing but is not blocked: the cap is per tag.
    fs.writeFileSync(path.join(f.base, "work", "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.3.0", scripts: { setup: "node -e 0", test: "node -e 0" } }));
    git(path.join(f.base, "work"), "commit", "-qam", "release 0.3.0");
    git(path.join(f.base, "work"), "tag", "v0.3.0");
    git(path.join(f.base, "work"), "push", "-q", "--tags", "origin", "HEAD:main");
    const r5 = await failer.check();
    assert.notStrictEqual(r5.status, "staging-capped", `a newer tag is not blocked by the older tag's cap (got ${JSON.stringify(r5)})`);
    assert.strictEqual(r5.latest, "v0.3.0", "the newer tag is the target");
    assert.strictEqual(r5.attempts, 1, "the newer tag's first failure is attempt 1 of its own count");
  }, 120000);

  it("the disk floor: staging is refused below the floor and the lead/owner are told once (free-space reader injected)", async () => {
    const f = fixture();
    const broadcasts: string[] = [];
    let reads = 0;
    const u = new updater.Updater({
      home: f.home,
      diskFloorGB: 10,
      freeDiskGB: () => { reads++; return 1.5; },
      runOverride: async () => { throw new Error("must not stage below the floor"); },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: (t: string) => broadcasts.push(t),
      intervalMs: 10_000_000,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "disk-floor", JSON.stringify(r));
    assert.ok(r.freeGB !== undefined, "the result names the free space seen");
    // The lead/owner notice, once — not once per check.
    assert.strictEqual(broadcasts.length, 1, `exactly one broadcast for the disk floor, got ${JSON.stringify(broadcasts)}`);
    assert.match(broadcasts[0], /free disk 1\.5 GB is below the 10 GB floor/, "the notice names the floor and the free space");
    const r2 = await u.check();
    assert.strictEqual(r2.status, "disk-floor", "still refused on the next check");
    assert.strictEqual(broadcasts.length, 1, "no second broadcast for the same floor");
    assert.ok(reads >= 2, "the free-space reader is consulted on every check");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 60000);

  it("paused means no fetch: policy updates.paused stops the check before any fetch", async () => {
    const f = fixture();
    let ran = false;
    const u = new updater.Updater({
      home: f.home,
      policy: { updates: { paused: true } },
      runOverride: async () => { ran = true; return ""; },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      broadcast: () => {},
      intervalMs: 10_000_000,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updates-paused", JSON.stringify(r));
    assert.strictEqual(ran, false, "no command ran — not even the fetch (runOverride sees every command the updater runs)");
    // The state file records why, so doctor shows it. (This test's Updater is
    // constructed directly, so the state file lands beside the fixture home —
    // read it there.)
    const st = JSON.parse(fs.readFileSync(u.stateFile, "utf8"));
    assert.strictEqual(st.status, "updates-paused", "the state names the pause");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
  }, 60000);

  // #142 round 4 (review, HIGH): the doorbell builds the Updater once, so a
  // policy read at construction made updates.paused take effect only after a
  // window reload. The Updater now takes a policy getter (the doorbell passes
  // the workspace's loadPolicy) and re-reads it at the start of every check.
  const policyUpdater = (f: { home: string }, ws: string, extra: Record<string, unknown> = {}) => {
    let ran = false;
    const u = new updater.Updater({
      home: f.home,
      policyGetter: () => policyMod.loadPolicy(ws),
      runOverride: async () => { ran = true; return ""; },
      log: () => {}, isIdle: () => true, installVsix: async () => {}, promptReload: async () => {},
      announce: () => {}, broadcast: () => {}, intervalMs: 10_000_000, ...extra,
    });
    return { u, ran: () => ran };
  };
  const writePolicy = (ws: string, text: string) => {
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), text);
  };

  it("updates.paused set AFTER the Updater is built pauses the next check: nothing is fetched", async () => {
    const f = fixture();
    const ws = path.join(f.base, "ws");
    const { u, ran } = policyUpdater(f, ws);
    // No policy at construction; the owner pauses updates afterwards.
    writePolicy(ws, JSON.stringify({ updates: { paused: true } }));
    const originMainBefore = fs.existsSync(path.join(f.home, ".git", "refs", "remotes", "origin", "main"));
    const r = await u.check();
    assert.strictEqual(r.status, "updates-paused", JSON.stringify(r));
    assert.strictEqual(ran(), false, "no staged step ran");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
    assert.strictEqual(fs.existsSync(path.join(f.home, ".git", "refs", "remotes", "origin", "main")), originMainBefore, "no fetch touched origin/main");
  }, 60000);

  it("an invalid policy.json (\"paused\": \"true\", a string) pauses the check with a reason naming the invalid policy, told once", async () => {
    const f = fixture();
    const ws = path.join(f.base, "ws");
    writePolicy(ws, JSON.stringify({ updates: { paused: "true" } }));
    const broadcasts: string[] = [];
    const { u, ran } = policyUpdater(f, ws, { broadcast: (t: string) => broadcasts.push(t) });
    const r = await u.check();
    assert.strictEqual(r.status, "updates-paused", JSON.stringify(r));
    assert.strictEqual(ran(), false, "no staged step ran");
    assert.ok(!fs.existsSync(u.staging), "nothing was staged");
    const st = JSON.parse(fs.readFileSync(u.stateFile, "utf8"));
    assert.strictEqual(st.status, "updates-paused");
    assert.match(st.reason, /policy\.json is invalid/, `the state names the invalid policy: ${st.reason}`);
    assert.match(st.reason, /updates\.paused must be true or false/, "and the validation error");
    const r2 = await u.check();
    assert.strictEqual(r2.status, "updates-paused", "still paused on the next check");
    assert.strictEqual(broadcasts.filter((b) => /policy\.json is invalid/.test(b)).length, 1, `told once: ${JSON.stringify(broadcasts)}`);
  }, 60000);

  it("the staged integrity check: a build that produces none of the expected outputs fails the staging", async () => {
    const f = fixture();
    // A build step that "succeeds" but writes nothing into the staging tree.
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]], {
      expectedBuildOutputs: ["extension/agent-bridge.vsix"],
    }).check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
    assert.match(r.error ?? "", /expected outputs/, "the failure names the integrity check");
  }, 60000);

  // --- kept from #100: priority, time cap, no false pass ---

  it("a real staged step that exits non-zero FAILS the check (never read as a pass)", async () => {
    const f = fixture();
    const r = await realBuild(f, [["node", ["-e", "process.exit(7)"]]]).check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
  }, 60000);

  it("a real staged step that exits 0 passes promptly, well inside the time cap", async () => {
    const f = fixture();
    const t0 = Date.now();
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]], {
      expectedBuildOutputs: [],
    }).check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(Date.now() - t0 < 15000, `returned in ${Date.now() - t0} ms`);
  }, 60000);

  it("the staged step's own process gets below-normal priority through os.setPriority", async () => {
    const f = fixture();
    const calls: Array<[number, number]> = [];
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]], {
      expectedBuildOutputs: [],
      setPriority: (pid: number, prio: number) => { calls.push([pid, prio]); },
    }).check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(calls.length >= 1, "setPriority was called for the staged step");
    assert.ok(calls.every(([pid, prio]) => pid > 0 && prio === os.constants.priority.PRIORITY_BELOW_NORMAL), JSON.stringify(calls));
  }, 60000);

  it("a priority that cannot be set is logged and the run carries on", async () => {
    const f = fixture();
    const logs: string[] = [];
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]], {
      expectedBuildOutputs: [],
      setPriority: () => { throw new Error("EPERM: not permitted"); },
      log: (m: string) => logs.push(m),
    }).check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(logs.some((m) => /priority/.test(m) && /EPERM/.test(m)), JSON.stringify(logs));
  }, 60000);

  it("the staged run is time-capped and priority lowering defaults on", () => {
    const f = fixture();
    const u = new updater.Updater({ home: f.home, log: () => {}, isIdle: () => true, installVsix: async () => {}, promptReload: async () => {}, announce: () => {}, broadcast: () => {} });
    assert.strictEqual(u.stagedRunTimeoutMs, 10 * 60 * 1000, "default 10-minute cap on the staged build run");
    assert.strictEqual(u.stagedPriority, true, "priority lowering is on by default");
    assert.strictEqual(u.asideLimit, 1, "at most one staging-aside folder is kept (#142 (8))");
  });
});
