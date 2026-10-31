// #100 (owner load concern, 2026-10-31): the updater's staged run is the
// release's TARGETED smoke check, not the full 467-test suite (the lead runs
// that before the tag). It must:
// - select a small smoke suite through AB_TEST_FILES (the runner's own env var);
// - run under a time cap (stagedRunTimeoutMs, default 10 min);
// - run at low priority on the real spawn path — stagedWrap gives nice -n 10
//   on POSIX and start /belownormal on Windows (platform-injectable, pure);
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
  stagedWrap: (cmd: string, args: string[], o?: { priority?: boolean; platform?: string }) => [string, string[]];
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

  it("stagedWrap lowers priority per platform and is a no-op when disabled", () => {
    // POSIX: nice -n 10 <cmd> <args...>.
    const [nCmd, nArgs] = updater.stagedWrap("/usr/bin/node", ["-e", "0"], { platform: "darwin" });
    assert.strictEqual(nCmd, "nice");
    assert.deepStrictEqual(nArgs, ["-n", "10", "/usr/bin/node", "-e", "0"]);
    // Windows: cmd start /belownormal.
    const [wCmd, wArgs] = updater.stagedWrap("node.exe", ["-e", "0"], { platform: "win32" });
    assert.strictEqual(wCmd, "cmd");
    assert.match(wArgs.join(" "), /belownormal/);
    // Disabled: the command passes through unchanged.
    const [pCmd, pArgs] = updater.stagedWrap("/usr/bin/node", ["-e", "0"], { priority: false, platform: "darwin" });
    assert.strictEqual(pCmd, "/usr/bin/node");
    assert.deepStrictEqual(pArgs, ["-e", "0"]);
  });

  it("the staged run is time-capped and priority lowering defaults on", () => {
    const f = fixture();
    const u = new updater.Updater({ home: f.home, log: () => {}, isIdle: () => true, installVsix: async () => {}, promptReload: async () => {}, announce: () => {} });
    assert.strictEqual(u.stagedRunTimeoutMs, 10 * 60 * 1000, "default 10-minute cap on the staged build/test run");
    assert.strictEqual(u.stagedPriority, true, "priority lowering is on by default");
  });
});
