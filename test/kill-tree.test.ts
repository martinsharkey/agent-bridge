// Part 2 of brief v070-update-notices-windows-kill (#54): killTree kills the
// staged test run's process tree on Windows with the vendor's own
// `taskkill /PID <pid> /T /F` through execFile and no shell, and the POSIX
// group kill is unchanged. The tests simulate win32 by injecting the platform
// and the runner (the suite runs on macOS); the live Windows confirmation is
// NEEDS WINDOWS. Seen failing first: killTree returned false on win32.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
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

// v0.7.7 round 8 (#113 review, item 5): ONE killTree, in extension/kill-tree.js
// (packaged in the VSIX: extension/ has no .vscodeignore or files list, so vsce
// packs every file there), used by both the updater and the test runner.
// Seen failing first: the module did not exist and the runner had its own
// taskkill command.
test("one shared killTree: the updater re-exports it and the runner imports it, with no taskkill of its own", () => {
  const shared = require(path.join(root, "extension", "kill-tree.js"));
  assert.equal(typeof shared.killTree, "function");
  assert.equal(killTree, shared.killTree, "the updater's killTree IS the shared one");
  const runnerSrc = fs.readFileSync(path.join(root, "scripts", "run-tests.mjs"), "utf8");
  assert.ok(runnerSrc.includes('import { killTree } from "../extension/kill-tree.js";'), "the runner imports the shared killTree");
  assert.ok(!runnerSrc.includes("taskkill"), "the runner builds no taskkill command itself");
  const updaterSrc = fs.readFileSync(path.join(root, "extension", "updater.js"), "utf8");
  assert.ok(!updaterSrc.includes("function killTree"), "the updater no longer defines its own");
});

test("the shared killTree passes the asked signal on POSIX (the runner's SIGKILL escalation) and always uses taskkill /T /F on win32", () => {
  const calls: string[] = [];
  const realKill = process.kill.bind(process);
  (process as any).kill = (pid: number, sig?: string) => { calls.push(`${pid} ${sig}`); return true as any; };
  try {
    assert.equal(killTree({ pid: 4242, kill: () => true }, { platform: "darwin", signal: "SIGKILL" }), true);
  } finally {
    (process as any).kill = realKill;
  }
  assert.deepEqual(calls, ["-4242 SIGKILL"]);
  const win: string[][] = [];
  assert.equal(killTree({ pid: 4242 }, { platform: "win32", signal: "SIGINT", exec: (cmd: string, args: string[]) => { win.push([cmd, ...args]); } }), true);
  assert.deepEqual(win, [["taskkill", "/PID", "4242", "/T", "/F"]]);
});

// v0.7.7 final review: a child that has already exited may have had its pid
// (and on POSIX its group id) reused by an unrelated process — killTree must
// not signal it unless the caller has just checked the group itself.
test("an exited child is never signalled: no taskkill on win32, no process.kill on POSIX", () => {
  const calls: string[][] = [];
  for (const exited of [{ exitCode: 1, signalCode: null }, { exitCode: null, signalCode: "SIGTERM" }]) {
    const ok = killTree({ pid: 4242, ...exited }, { platform: "win32", exec: (_c: string, a: string[]) => { calls.push(a); } });
    assert.equal(ok, false, `exited child ${JSON.stringify(exited)} is refused on win32`);
  }
  assert.equal(calls.length, 0, `taskkill never ran: ${JSON.stringify(calls)}`);
  const realKill = process.kill;
  const sent: unknown[] = [];
  (process as any).kill = (...a: unknown[]) => { sent.push(a); return true; };
  try {
    const ok = killTree({ pid: 4242, exitCode: 0, signalCode: null, kill: () => { sent.push("child.kill"); return true; } }, { platform: "darwin" });
    assert.equal(ok, false, "exited child is refused on POSIX");
  } finally {
    (process as any).kill = realKill;
  }
  assert.equal(sent.length, 0, `nothing was signalled: ${JSON.stringify(sent)}`);
});

test("groupChecked lets a caller that has just checked the group signal it even though the leader exited", () => {
  const calls: string[][] = [];
  const ok = killTree({ pid: 4242, exitCode: 0, signalCode: null }, { platform: "win32", groupChecked: true, exec: (_c: string, a: string[]) => { calls.push(a); } });
  assert.equal(ok, true);
  assert.deepEqual(calls, [["/PID", "4242", "/T", "/F"]]);
});

test("a pid that is not a positive integer is refused (pid 0 would signal the caller's own group)", () => {
  const calls: string[][] = [];
  for (const pid of [0, -5, Number.NaN, 1.5]) {
    const ok = killTree({ pid }, { platform: "win32", exec: (_c: string, a: string[]) => { calls.push(a); } });
    assert.equal(ok, false, `pid ${pid} refused`);
  }
  assert.equal(calls.length, 0, JSON.stringify(calls));
});
