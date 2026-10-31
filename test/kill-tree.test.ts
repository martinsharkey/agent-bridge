// Part 2 of brief v070-update-notices-windows-kill (#54): killTree kills the
// staged test run's process tree on Windows with the vendor's own
// `taskkill /PID <pid> /T /F` through execFile and no shell, and the POSIX
// group kill is unchanged. The tests simulate win32 by injecting the platform
// and the runner (the suite runs on macOS); the live Windows confirmation is
// NEEDS WINDOWS. Seen failing first: killTree returned false on win32.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { killTree } = require(path.join(root, "extension", "updater.js"));

test("on win32 (simulated): taskkill /PID <child pid> /T /F, no shell", () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const ok = killTree({ pid: 4242 }, {
    platform: "win32",
    exec: (cmd: string, args: string[]) => { calls.push({ cmd, args }); },
  });
  assert.equal(ok, true, "the Windows tree kill ran");
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.equal(calls[0].cmd, "taskkill");
  assert.deepEqual(calls[0].args, ["/PID", "4242", "/T", "/F"]);
  // exec is the injected runner itself — the production default is execFileSync
  // (no shell string is ever built); assert the args are passed as an argv
  // array, never a single shell string.
  assert.ok(Array.isArray(calls[0].args), "the call is argv-form, not a shell string");
});

test("on win32 (simulated): a taskkill failure is a false, never a throw", () => {
  const ok = killTree({ pid: 4242 }, {
    platform: "win32",
    exec: () => { throw new Error("not found"); },
  });
  assert.equal(ok, false);
});

test("on POSIX: the existing group kill of the child's tree is unchanged", () => {
  // A dead pid: the group kill misses, the direct kill misses too — false,
  // never a throw. The important part: no taskkill call happens on POSIX.
  let taskkill = 0;
  const ok = killTree({ pid: -999999, kill: () => { throw new Error("ESRCH"); } }, {
    platform: "darwin",
    exec: () => { taskkill++; },
  });
  assert.equal(ok, false);
  assert.equal(taskkill, 0, "POSIX never calls taskkill");
});

test("on POSIX: a killable group or child is killed and reported true", () => {
  const killed: string[] = [];
  const fakeChild = { pid: process.pid, kill: (sig: string) => killed.push(`direct ${sig}`) };
  // process.pid's group: the group kill fires for our own process group with
  // SIGTERM delivered to... not this process — stub process.kill for the
  // group call instead of risking a real signal.
  const realKill = process.kill.bind(process);
  const calls: string[] = [];
  (process as any).kill = (pid: number, sig?: string) => { calls.push(`${pid} ${sig}`); return true as any; };
  try {
    const ok = killTree(fakeChild, { platform: "linux", exec: () => { throw new Error("no taskkill on POSIX"); } });
    assert.equal(ok, true);
    assert.deepEqual(calls, [`${-fakeChild.pid} SIGTERM`], "the group kill fired first, unchanged");
    assert.deepEqual(killed, [], "the direct kill is only a fallback");
  } finally {
    (process as any).kill = realKill;
  }
});

test("no child or a pid-less child is a plain false", () => {
  assert.equal(killTree(null), false);
  assert.equal(killTree({}), false);
});
