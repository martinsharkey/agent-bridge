// v0.6.5 updater worktree tests (brief agent-bridge-v062-finish, items K/#44,
// 7/#54, 11, #63). Red first: each test names the behaviour the item requires.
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
const { Updater, acquireLock } = require(path.join(root, "extension", "updater.js"));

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
  const base = mkdtemp("ab-upd65-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.1.0");
  const home = path.join(base, "home");
  git(base, "clone", "-q", "--branch", "v0.1.0", origin, home);
  const events: string[] = [];
  const mk = (over: Record<string, unknown> = {}) =>
    new Updater({
      home,
      build: [[process.execPath, ["-e", "process.exit(0)"]]],
      log: (m: string) => events.push(m),
      isIdle: () => true,
      installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
      promptReload: async (v: string) => { events.push(`reload ${v}`); },
      announce: (v: string, from: string) => { events.push(`announce ${from}->${v}`); },
      ...over,
    } as any);
  return { base, work, home, events, mk };
}

// --- K/#44: VSIX install fallback + retry until the loaded version matches ---

describe("K/#44 VSIX install fallback and retry", () => {
  it("a failing VSIX install records 'swapped-not-installed', is retried on the next check once the install succeeds, and broadcasts UPDATE FAILED", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const broadcasts: string[] = [];
    const stateFile = path.join(f.base, ".upd65-state.json");
    let loaded = "0.1.0"; // what the editor reports as loaded
    let fail = true;
    const u = f.mk({
      stateFile,
      loadedVersion: () => loaded,
      installVsix: async () => {
        if (fail) throw new Error("Cannot read properties of undefined (reading 'file')");
        loaded = "0.2.0";
      },
      broadcast: (t: string) => broadcasts.push(t),
    });
    const r1 = await u.check();
    assert.strictEqual(r1.status, "swapped-not-installed", JSON.stringify(r1));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(f.home, "package.json"), "utf8")).version, "0.2.0", "the swap itself succeeded");
    assert.ok(broadcasts.some((b) => /UPDATE FAILED/.test(b)), JSON.stringify(broadcasts));
    // The next check retries the install instead of reporting up-to-date.
    fail = false;
    const r2 = await u.check();
    assert.strictEqual(r2.status, "updated", JSON.stringify(r2));
    assert.strictEqual(loaded, "0.2.0");
  });

  it("installVsix failure falls back to the editor CLI install before giving up", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const calls: string[] = [];
    let loaded = "0.1.0";
    const u = f.mk({
      loadedVersion: () => loaded,
      installVsix: async () => { calls.push("api"); throw new Error("Cannot read properties of undefined (reading 'file')"); },
      installVsixFallback: async () => { calls.push("cli"); loaded = "0.2.0"; },
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.deepStrictEqual(calls, ["api", "cli"], "the CLI fallback ran after the API install failed");
  });

  it("after the swap the workspace is repaired (session-start/self-heal), never re-inited with plain init", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const cmds: string[] = [];
    // Record every child process the updater spawns in the staged/live home.
    const u = f.mk({
      loadedVersion: () => "0.2.0",
      workspaces: () => ["/tmp/some-ws"],
      repairCommand: async (cmd: string, args: string[]) => { cmds.push(args.join(" ")); },
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(cmds.length > 0, "a post-swap repair ran");
    for (const c of cmds) {
      assert.ok(/session-start|doctor/.test(c), `post-swap command must repair, not plain-init: ${c}`);
      assert.ok(!/(^|\s)init(\s|$)/.test(c), `plain init is forbidden post-swap: ${c}`);
    }
  });
});

// --- 7/#54: waitIdle uses the v0.6.2 liveness rule --------------------------

describe("7/#54 waitIdle liveness rule", () => {
  it("an update completes when one seat holds a restored task with no events since activation", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    // The v0.6.2 liveness rule: a seat whose current task has shown no event
    // since activation and is restored-idle by the host's history is NOT busy.
    // isIdle() alone (stack non-empty) says busy; busySeats() applies the
    // liveness rule and reports no busy seats. The updater must use busySeats.
    const u = f.mk({
      isIdle: () => false, // the old rule: a restored task leaves the stack non-empty
      busySeats: () => [], // the liveness rule: the restored-idle seat is not busy
      pollMs: 5, deferLimit: 20,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
  });

  it("while waiting, the state file records 'waiting-idle' with the busy seats' names", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const stateFile = path.join(f.base, ".upd65-state-wait.json");
    let busy = true;
    const u = f.mk({
      stateFile,
      busySeats: () => (busy ? ["zoo", "claude"] : []),
      pollMs: 5, deferLimit: 600,
    });
    // Deterministic under load: the runner executes test files concurrently, and
    // a blind timer can starve the poller for the whole ~200 ms busy window. The
    // seat stays busy until the poller has actually SEEN a waiting-idle record.
    // No timed fallback: the idle wait only starts after staging, which under a
    // full Windows run outlasted the old 2 s fallback (#100), so no waiting-idle
    // record was ever written. A broken updater still finishes: waitIdle gives up
    // after deferLimit polls and the check reports deferred, failing below.
    const flipWhenSeen = setInterval(() => { if (seen.length > 0) busy = false; }, 5);
    // Poll the state file while the check runs: the waiting-idle record is
    // transient and is overwritten by the final result.
    const seen: string[] = [];
    let checkDone = false;
    const poller = (async () => {
      while (!checkDone) {
        try {
          const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
          if (st.status === "waiting-idle") seen.push(st.reason);
        } catch {}
        await new Promise((res) => setTimeout(res, 5));
      }
    })();
    const r = await u.check().finally(() => {
      checkDone = true;
      clearInterval(flipWhenSeen);
    });
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    await poller;
    assert.ok(seen.length > 0, "a waiting-idle state record was written");
    assert.match(seen[0], /zoo/);
    assert.match(seen[0], /claude/);
    // Doctor shows it: the existing checkUpdaterState reports the status and reason.
    const doctorMod = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    fs.writeFileSync(stateFile, JSON.stringify({ at: new Date().toISOString(), result: "INFO", status: "waiting-idle", version: "v0.2.0", reason: seen[0] }));
    const check = doctorMod.checkUpdaterState(stateFile);
    assert.match(check.detail, /waiting-idle/);
    assert.match(check.detail, /zoo/);
  });
});

// --- 11: stale update lock ---------------------------------------------------

describe("11 stale update lock", () => {
  it("a lock held past the defer limit by a live pid is taken over, with the takeover logged and recorded", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    const logs: string[] = [];
    // A lock written by a live pid (the test runner's parent), acquired long ago, holder in wait phase.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, acquiredAt: new Date(Date.now() - 3600_000).toISOString(), phase: "wait-idle" }));
    const u = f.mk({
      pollMs: 5, deferLimit: 10, // limit = 50 ms; the lock is 1 h old
      log: (m: string) => logs.push(m),
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(logs.some((m) => /stale update lock/i.test(m) && /take/i.test(m)), JSON.stringify(logs));
  });

  it("a fresh lock is respected", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString(), phase: "check" }));
    const r = await f.mk().check();
    assert.strictEqual(r.status, "another-window-updating", JSON.stringify(r));
  });

  it("a lock whose holder pid is gone is taken over even when fresh", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    // A pid that cannot exist (negative) is gone.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: -999999, acquiredAt: new Date().toISOString(), phase: "check" }));
    const r = await f.mk().check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
  });

  it("'another-window-updating' is a normal state: never an UPDATE FAILED broadcast", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString(), phase: "check" }));
    const broadcasts: string[] = [];
    const u = f.mk({ broadcast: (t: string) => broadcasts.push(t) });
    await u.check();
    await u.check();
    assert.ok(!broadcasts.some((b) => /UPDATE FAILED/.test(b)), JSON.stringify(broadcasts));
  });

  // --- #80: a lock-held check is a skip (skipped-locked), and real failures name the tag ---

  it("#80 a lock held by another live pid logs a line, records 'skipped-locked' with no broadcast", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString(), phase: "check" }));
    const stateFile = path.join(f.base, ".upd80-state.json");
    const broadcasts: string[] = [];
    const logs: string[] = [];
    const u = f.mk({ stateFile, broadcast: (t: string) => broadcasts.push(t), log: (m: string) => logs.push(m) });
    const r = await u.check();
    assert.strictEqual(r.status, "another-window-updating", JSON.stringify(r));
    assert.ok(!broadcasts.some((b) => /UPDATE/.test(b)), JSON.stringify(broadcasts));
    assert.ok(logs.some((m) => /held by another live process/.test(m)), JSON.stringify(logs));
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.strictEqual(st.status, "skipped-locked");
    assert.strictEqual(st.result, "OK");
  });

  it("#80 a real failure's broadcast contains the tag, never 'unknown'", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const broadcasts: string[] = [];
    // A build step that fails with no recognizable failing test and no tag in
    // the error text: the broadcast must still name v0.2.0.
    const u = f.mk({
      build: [[process.execPath, ["-e", "process.stderr.write('boom\\n'); process.exit(1)"]]],
      broadcast: (t: string) => broadcasts.push(t),
    });
    const r = await u.check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
    assert.strictEqual(broadcasts.length, 1, JSON.stringify(broadcasts));
    assert.match(broadcasts[0], /UPDATE FAILED v0\.2\.0/);
    assert.ok(!broadcasts[0].includes("unknown"), broadcasts[0]);
  });

  it("the lock is written with pid, acquiredAt and phase, and old plain-pid locks still work", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const lockFile = path.join(f.base, ".home-update.lock");
    await f.mk().check();
    // After a completed update the lock is released; write one by hand through acquireLock.
    const release2 = acquireLock(lockFile);
    assert.ok(release2, "acquired");
    const rec = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.strictEqual(rec.pid, process.pid);
    assert.ok(typeof rec.acquiredAt === "string" && rec.acquiredAt.length > 0, "acquiredAt recorded");
    assert.ok(typeof rec.phase === "string" && rec.phase.length > 0, "holder phase recorded");
    release2();
    // A legacy plain-pid lock held by a live pid (the test runner's parent) is respected.
    fs.writeFileSync(lockFile, String(process.ppid));
    const rr = await f.mk().check();
    assert.strictEqual(rr.status, "another-window-updating");
  });
});

// --- #63: staged build/tests under the extension host ------------------------

describe("#63 staged tests under the extension host", () => {
  it("the staged build/tests run with a clean env: no ELECTRON_RUN_AS_NODE or VSCODE_* vars, and the system node", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    let seenEnv: Record<string, string> | undefined;
    let seenCmd: string | undefined;
    // A build step that records the env and command it ran with. run() must
    // strip the extension-host pollution before spawning it.
    const build: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];
    const u = f.mk({
      build,
      runOverride: async (cmd: string, args: string[], opts: any) => {
        if (args[0] === "-e" && args[1] === "process.exit(0)") { seenCmd = cmd; seenEnv = opts.env; }
        return "";
      },
    });
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.VSCODE_PID = "1234";
    try {
      const r = await u.check();
      assert.strictEqual(r.status, "updated", JSON.stringify(r));
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE;
      delete process.env.VSCODE_PID;
    }
    assert.ok(seenEnv, "the build step ran");
    assert.ok(!("ELECTRON_RUN_AS_NODE" in seenEnv!), `ELECTRON_RUN_AS_NODE must be stripped: ${JSON.stringify(seenEnv)}`);
    assert.ok(!Object.keys(seenEnv!).some((k) => k.startsWith("VSCODE_")), `VSCODE_* must be stripped: ${JSON.stringify(Object.keys(seenEnv!))}`);
    assert.strictEqual(seenCmd, process.execPath, "the system node (process.execPath of the CLI-spawned node), not the extension host's electron");
  });

  it("a failing staged run saves its output and names the failing test in the broadcast and the state", async () => {
    const f = fixture();
    release(f.work, "0.2.0");
    const broadcasts: string[] = [];
    const stateFile = path.join(f.base, ".upd65-state-63.json");
    // A failing test run whose output names the test.
    const build: Array<[string, string[]]> = [[process.execPath, ["-e", "console.error('not ok 3 - updater waits for idle seats'); process.exit(1)"]]];
    const u = f.mk({
      build,
      stateFile,
      broadcast: (t: string) => broadcasts.push(t),
    });
    const r = await u.check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
    assert.ok(broadcasts.some((b) => /updater waits for idle seats/.test(b)), `broadcast names the failing test: ${JSON.stringify(broadcasts)}`);
    // The state record names it too (the title's "and the state").
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.match(state.reason, /not ok 3 - updater waits for idle seats/, `state names the failing line: ${state.reason}`);
    assert.match(state.reason, /attempt 1\/\d+; full output: .*staging-run-/, "attempt count and saved-log path kept");
    // The failing run's output is saved next to the state file.
    const saved = fs.readdirSync(path.dirname(stateFile)).filter((n) => n.includes("staging-run"));
    assert.ok(saved.length > 0, `failing run output saved: ${fs.readdirSync(path.dirname(stateFile))}`);
    const text = fs.readFileSync(path.join(path.dirname(stateFile), saved[0]), "utf8");
    assert.match(text, /updater waits for idle seats/);
  });
});
