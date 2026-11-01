// #100 (owner load concern, 2026-10-31): the updater's staged run is the
// release's TARGETED smoke check, not the full 467-test suite (the lead runs
// that before the tag). It must:
// - select a small smoke suite through AB_TEST_FILES (the runner's own env var);
// - run under a time cap (stagedRunTimeoutMs, default 10 min);
// - run at low priority: the staged step is spawned directly and its process
//   gets os.setPriority(PRIORITY_BELOW_NORMAL) (setPriority is injectable);
// - still hand runOverride the UNWRAPPED system node (the existing contract).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

/** An origin with a release newer than the home clone, updater-v065 style. */
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-100-"));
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

describe("#100: the staged run is a lighter, capped, low-priority smoke check", () => {
  it("the default staged build selects a small smoke suite via AB_TEST_FILES, not the full suite", async () => {
    const f = fixture();
    let seenEnv: Record<string, string> | undefined;
    let seenArgs: string[] | undefined;
    const u = new updater.Updater({
      home: f.home,
      runOverride: async (cmd: string, args: string[], opts: any) => {
        if (args.includes("test")) { seenArgs = args; seenEnv = opts.env; }
        return "";
      },
      log: () => {},
      isIdle: () => true,
      installVsix: async () => {},
      promptReload: async () => {},
      announce: () => {},
      intervalMs: 10_000_000,
    });
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(seenArgs, "the default test step ran (no injected build)");
    const selected = (seenEnv!.AB_TEST_FILES ?? "").split(path.delimiter).filter(Boolean);
    assert.ok(selected.length > 0 && selected.length <= 5, `a small smoke suite is selected: ${JSON.stringify(selected)}`);
    assert.ok(selected.every((p) => p.endsWith(".test.ts")), `smoke files are test files: ${JSON.stringify(selected)}`);
  }, 120000);

  /** An updater whose staged build is real child processes (no runOverride). */
  const realBuild = (f: { home: string }, build: Array<[string, string[]]>, extra: Record<string, unknown> = {}) =>
    new updater.Updater({
      home: f.home, build, log: () => {}, isIdle: () => true, installVsix: async () => {},
      promptReload: async () => {}, announce: () => {}, intervalMs: 10_000_000, stagedRunTimeoutMs: 20000, ...extra,
    });

  it("a real staged step that exits non-zero FAILS the check (never read as a pass)", async () => {
    const f = fixture();
    const r = await realBuild(f, [["node", ["-e", "process.exit(7)"]]]).check();
    assert.strictEqual(r.status, "staging-failed", JSON.stringify(r));
  }, 60000);

  it("a real staged step that exits 0 passes promptly, well inside the time cap", async () => {
    // #100 on Windows: the old cmd `start /belownormal /wait` wrapper never
    // returned under execFile, so every Windows staged run hit the cap.
    const f = fixture();
    const t0 = Date.now();
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]]).check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(Date.now() - t0 < 15000, `returned in ${Date.now() - t0} ms`);
  }, 60000);

  it("the staged step's own process gets below-normal priority through os.setPriority", async () => {
    const f = fixture();
    const calls: Array<[number, number]> = [];
    const r = await realBuild(f, [["node", ["-e", "process.exit(0)"]]], {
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
      setPriority: () => { throw new Error("EPERM: not permitted"); },
      log: (m: string) => logs.push(m),
    }).check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    assert.ok(logs.some((m) => /priority/.test(m) && /EPERM/.test(m)), JSON.stringify(logs));
  }, 60000);

  it("the staged run is time-capped and priority lowering defaults on", () => {
    const f = fixture();
    const u = new updater.Updater({ home: f.home, log: () => {}, isIdle: () => true, installVsix: async () => {}, promptReload: async () => {}, announce: () => {} });
    assert.strictEqual(u.stagedRunTimeoutMs, 10 * 60 * 1000, "default 10-minute cap on the staged build/test run");
    assert.strictEqual(u.stagedPriority, true, "priority lowering is on by default");
  });
});
