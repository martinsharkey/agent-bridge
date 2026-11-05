// Issue #140 (finding F7): `watch` only accepted messages with no replyTo, or
// <seat>-question / <seat>-approval subjects. A worker's completion report is
// a REPLY, so an addressed, unread, forYou:true message woke no one (three
// live cases; the latest cost 80 minutes). Expected:
//   (a) `watch` wakes on an unread reply addressed to the seat when no live
//       ask/wait process holds that reply.
//   (b) While a live waiter holds it, the waiter gets it and `watch` does not
//       double-report it.
//   (c) `watch` and `wake` share ONE filter function, not two copies.
//   (d) A message already unread when `watch` starts returns at once.
//   (e) No regression of #165: old messages that were already announced must
//       not cause a wake loop (the woken set stays).
// Every test drives the REAL CLI (spawn of cli/agent-bridge.mjs) against a
// fixture workspace, the same way test/v070-ask-alerts.test.ts does. On
// failure the spawned children are killed in a finally, so a failing run
// (e.g. on the unfixed baseline) leaves no watcher behind holding the pipe.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const src = (rel: string) => pathToFileURL(path.join(root, ...rel.split("/"))).href;

const mb: any = await import(src("server/src/mailbox.ts"));

const tmpWs = () => {
  const ws = mkdtemp("ab-140-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return ws;
};

const envFor = (ws: string, seat = "claude") =>
  ({
    ...process.env,
    AGENT_BRIDGE_NAME: seat,
    AGENT_BRIDGE_HOST_PROBE: "0",
    CLAUDE_PROJECT_DIR: ws,
  }) as Record<string, string>;

// File-level registry of EVERY child this file spawns: after() kills them all,
// so no watcher can outlive the test run even if a test throws mid-flight.
const everyChild = new Set<ChildProcess>();
const killHard = (p: ChildProcess) => {
  if (p.exitCode !== null) return;
  p.kill("SIGTERM");
  const grace = setTimeout(() => { if (p.exitCode === null) p.kill("SIGKILL"); }, 1500);
  grace.unref?.();
};
after(() => { for (const p of everyChild) killHard(p); });

// Hang-proofing: never await a child's exit bare. exitWithin races the exit
// against a deadline well under the test timeout; on expiry the child is
// killed (SIGTERM, then SIGKILL after a grace) and the test fails with a
// named message instead of hanging the runner.
const DEADLINE_MS = 10000;
function exitWithin(proc: ChildProcess, ms = DEADLINE_MS, label = "watch"): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killHard(proc);
      reject(new assert.AssertionError({ message: `${label} did not return within ${ms / 1000} s` }));
    }, ms);
    proc.on("exit", (c) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(c);
    });
  });
}

// Per-test child tracker: everything still running when the test body ends
// (pass OR fail) is killed, so a failing run leaks no watchers.
function trackers() {
  const procs: ChildProcess[] = [];
  const track = (p: ChildProcess) => { procs.push(p); everyChild.add(p); return p; };
  const killAll = () => { for (const p of procs) if (p.exitCode === null) killHard(p); };
  return { track, killAll };
}

const startWatch = (ws: string, t: ReturnType<typeof trackers>) =>
  t.track(spawn(process.execPath, [cli, "--workspace", ws, "watch"], { env: envFor(ws) }));
const startWait = (ws: string, id: string, t: ReturnType<typeof trackers>) =>
  t.track(spawn(process.execPath, [cli, "--workspace", ws, "wait", id, "30"], { env: envFor(ws) }));
const startWake = (ws: string, t: ReturnType<typeof trackers>) =>
  t.track(spawn(process.execPath, [cli, "--workspace", ws, "wake"], { env: envFor(ws) }));

describe("#140: watch wakes on replies (F7)", () => {
  it("1. a reply (replyTo set) to the watching seat with no waiter: watch exits 0 and prints it", { timeout: 30000 }, async () => {
    const t = trackers();
    try {
      const ws = tmpWs();
      const proc = startWatch(ws, t);
      let stdout = "";
      proc.stdout!.on("data", (d) => (stdout += d));
      await sleep(1500); // let the watcher start
      // The F7 shape: a request of ours earlier (whose ask is long gone), and a
      // worker's completion report replying to it.
      const req = mb.sendMessage(ws, "claude", "zoo", "do the work");
      mb.replyTo(ws, "zoo", req.id, "done: all checks pass");
      const code = await exitWithin(proc, DEADLINE_MS, "watch");
      assert.strictEqual(code, 0, "watch must wake on a plain reply when no waiter holds it");
      const r = JSON.parse(stdout);
      assert.ok(r.messages.length >= 1, "the reply is delivered");
      assert.ok(r.messages.some((m: any) => m.replyTo === req.id), "the reply (its replyTo) is in the output");
    } finally { t.killAll(); }
  });

  it("2. the same reply while a live `wait <id>` process holds it: wait returns it, and watch does not exit on it", { timeout: 40000 }, async () => {
    const t = trackers();
    try {
      const ws = tmpWs();
      // An ask that timed out earlier left the request; the waiter resumes it.
      const req = mb.sendMessage(ws, "claude", "zoo", "slow work");
      const waiter = startWait(ws, req.id, t);
      let waitOut = "";
      waiter.stdout!.on("data", (d) => (waitOut += d));
      await sleep(1500); // the wait must hold the reply before it arrives
      const watcher = startWatch(ws, t);
      let watchOut = "";
      watcher.stdout!.on("data", (d) => (watchOut += d));
      mb.replyTo(ws, "zoo", req.id, "late but real");
      // The waiter gets it (exit 0, the reply in its output)...
      assert.strictEqual(await exitWithin(waiter, DEADLINE_MS, "wait"), 0, "wait returns the reply it holds");
      const r = JSON.parse(waitOut);
      assert.strictEqual(r.reply.body, "late but real");
      // ...and the watcher, live the whole time, did NOT exit on that reply.
      const stayedSilent = await Promise.race([exited(watcher).then((c) => c), sleep(3000).then(() => null)]);
      assert.strictEqual(stayedSilent, null, `watch must not double-report a reply a live waiter holds (exit ${stayedSilent}, out: ${watchOut})`);
    } finally { t.killAll(); }
  });

  it("3. a reply already unread before watch starts: watch returns at once", { timeout: 20000 }, async () => {
    const t = trackers();
    try {
      const ws = tmpWs();
      const req = mb.sendMessage(ws, "claude", "zoo", "earlier work");
      mb.replyTo(ws, "zoo", req.id, "finished while no one watched");
      const proc = startWatch(ws, t);
      let stdout = "";
      proc.stdout!.on("data", (d) => (stdout += d));
      const code = await exitWithin(proc, DEADLINE_MS, "watch");
      assert.strictEqual(code, 0, "watch returns at once for an already-unread reply");
      const r = JSON.parse(stdout);
      assert.ok(r.messages.some((m: any) => m.replyTo === req.id), "the backlog reply is delivered");
    } finally { t.killAll(); }
  });

  it("4. a plain new request and a <seat>-approval still wake it, as before", { timeout: 30000 }, async () => {
    // 4a: a plain new request (no replyTo).
    {
      const t = trackers();
      try {
        const ws = tmpWs();
        const proc = startWatch(ws, t);
        let stdout = "";
        proc.stdout!.on("data", (d) => (stdout += d));
        await sleep(1500);
        mb.sendMessage(ws, "zoo", "claude", "a plain new request");
        assert.strictEqual(await exitWithin(proc, DEADLINE_MS, "watch"), 0, "watch wakes on a plain new request");
        const r = JSON.parse(stdout);
        assert.ok(r.messages.some((m: any) => !m.replyTo && m.body === "a plain new request"));
      } finally { t.killAll(); }
    }
    // 4b: a <seat>-approval (the #49 alert shape — it carries a replyTo and
    // must wake the watcher even while its ask waits elsewhere).
    {
      const t = trackers();
      try {
        const ws = tmpWs();
        const proc = startWatch(ws, t);
        let stdout = "";
        proc.stdout!.on("data", (d) => (stdout += d));
        await sleep(1500);
        const req = mb.sendMessage(ws, "claude", "zoo", "work needing a click");
        mb.sendMessage(ws, "zoo", "claude", "waiting for an approval click", { subject: "zoo-approval", replyTo: req.id });
        assert.strictEqual(await exitWithin(proc, DEADLINE_MS, "watch"), 0, "watch wakes on a <seat>-approval");
        const r = JSON.parse(stdout);
        assert.ok(r.messages.some((m: any) => m.subject === "zoo-approval"));
      } finally { t.killAll(); }
    }
  });

  it("5. watch and wake agree, using the same fixtures through the one shared filter", { timeout: 40000 }, async () => {
    // 5a: the unheld reply wakes `wake` too (exit 2).
    {
      const t = trackers();
      try {
        const ws = tmpWs();
        const req = mb.sendMessage(ws, "claude", "zoo", "work for wake");
        mb.replyTo(ws, "zoo", req.id, "the completion report");
        const proc = startWake(ws, t);
        let out = "";
        proc.stdout!.on("data", (d) => (out += d));
        proc.stderr!.on("data", (d) => (out += d));
        const code = await exitWithin(proc, DEADLINE_MS, "wake");
        assert.strictEqual(code, 2, "wake exits 2 on the unheld reply (new work), like watch");
        assert.match(out, /the completion report/);
      } finally { t.killAll(); }
    }
    // 5b: the held reply wakes neither. watch side first.
    {
      const t = trackers();
      try {
        const ws = tmpWs();
        const req = mb.sendMessage(ws, "claude", "zoo", "held work");
        const waiter = startWait(ws, req.id, t);
        let waitOut = "";
        waiter.stdout!.on("data", (d) => (waitOut += d));
        await sleep(1500);
        const watcher = startWatch(ws, t);
        let watchOut = "";
        watcher.stdout!.on("data", (d) => (watchOut += d));
        const waker = startWake(ws, t);
        let wakeOut = "";
        waker.stdout!.on("data", (d) => (wakeOut += d));
        waker.stderr!.on("data", (d) => (wakeOut += d));
        mb.replyTo(ws, "zoo", req.id, "reply only the waiter may see");
        assert.strictEqual(await exitWithin(waiter, DEADLINE_MS, "wait"), 0);
        const watchExit = await Promise.race([exited(watcher).then((c) => c), sleep(3000).then(() => null)]);
        const wakeExit = await Promise.race([exited(waker).then((c) => c), sleep(3000).then(() => null)]);
        assert.strictEqual(watchExit, null, "watch does not wake on a held reply");
        assert.strictEqual(wakeExit, null, "wake does not wake on a held reply either — the two agree");
      } finally { t.killAll(); }
    }
    // 5c: the source has ONE shared filter, not two copies: `watch` and `wake`
    // both name heldReplyFilter, and the old two inline filters are gone.
    const text = fs.readFileSync(cli, "utf8");
    assert.match(text, /const fresh = heldReplyFilter\(seat\);/, "watch uses the shared filter");
    assert.match(text, /const freshFilter = heldReplyFilter\(seat\);/, "wake uses the shared filter");
    assert.ok(!/const fresh = \(m\) =>/.test(text), "watch's old private filter definition is gone");
    assert.ok(!/readInbox\(ws, seat\)\.filter\(/.test(text), "wake's old unfiltered read is gone");
    // The shared filter is defined exactly once and named by both commands.
    assert.strictEqual(text.split("const heldReplyFilter =").length - 1, 1, "ONE definition of the shared filter");
  });

  it("6. #165: a backlog of already-woken messages does not make wake fire again", { timeout: 30000 }, async () => {
    const t = trackers();
    try {
      const ws = tmpWs();
      // An unread backlog, announced by a first wake run (which exits 2)...
      const req = mb.sendMessage(ws, "claude", "zoo", "backlog work");
      mb.replyTo(ws, "zoo", req.id, "an already-announced report");
      const first = startWake(ws, t);
      let out1 = "";
      first.stdout!.on("data", (d) => (out1 += d));
      assert.strictEqual(await exitWithin(first, DEADLINE_MS, "wake"), 2, "the first wake announces the backlog");
      assert.match(out1, /already-announced report/);
      // ...and a second wake run over the same unread backlog must NOT fire on
      // it again (the woken set holds; no wake loop).
      const second = startWake(ws, t);
      let out2 = "";
      second.stdout!.on("data", (d) => (out2 += d));
      second.stderr!.on("data", (d) => (out2 += d));
      const code = await Promise.race([exited(second).then((c) => c), sleep(3500).then(() => null)]);
      assert.notStrictEqual(code, 2, `the second wake must not re-announce the same backlog (exit ${code}, out: ${out2})`);
    } finally { t.killAll(); }
  });

  it("7. a broadcast (to every seat) still wakes watch and wake, as in v0.7.9", { timeout: 30000 }, async () => {
    // A broadcast is forYou:false (information only), but it can ask a seat by
    // name, so it must still wake the seat; #140 changes replies only.
    const t = trackers();
    try {
      const ws = tmpWs();
      mb.sendMessage(ws, "zoo", "*", "for every seat: claude, please check this");
      const watcher = startWatch(ws, t);
      assert.strictEqual(await exitWithin(watcher, DEADLINE_MS, "watch"), 0, "watch wakes on a broadcast");
      const waker = startWake(ws, t);
      assert.strictEqual(await exitWithin(waker, DEADLINE_MS, "wake"), 2, "wake announces a broadcast");
    } finally { t.killAll(); }
  });

  it("8. after a CLI ask returns its reply, watch does not report that reply again", { timeout: 30000 }, async () => {
    // Fails on c484e2b: ask never marked its reply read and dropped its hold on
    // exit, so the reply was unread and unheld, and every watch re-reported it.
    const t = trackers();
    try {
      const ws = tmpWs();
      const asker = t.track(spawn(process.execPath, [cli, "--workspace", ws, "ask", "zoo", "please do it", "20"], { env: envFor(ws) }));
      let askOut = "";
      asker.stdout!.on("data", (d) => (askOut += d));
      // Wait for the ask's request to land, then reply to it as the worker.
      let req: any;
      for (let i = 0; i < 50 && !req; i++) {
        req = mb.allMessages(ws).find((m: any) => m.from === "claude" && m.to === "zoo");
        if (!req) await sleep(100);
      }
      assert.ok(req, "the ask sent its request");
      mb.replyTo(ws, "zoo", req.id, "done");
      assert.strictEqual(await exitWithin(asker, DEADLINE_MS, "ask"), 0, "ask returns the reply");
      assert.strictEqual(JSON.parse(askOut).reply.body, "done");
      // The seat already has the reply; a watch started now must stay silent.
      const watcher = startWatch(ws, t);
      let watchOut = "";
      watcher.stdout!.on("data", (d) => (watchOut += d));
      const code = await Promise.race([exited(watcher).then((c) => c), sleep(3000).then(() => null)]);
      assert.strictEqual(code, null, `watch must not re-report a reply ask already returned (exit ${code}, out: ${watchOut})`);
    } finally { t.killAll(); }
  });
});

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function exited(proc: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => proc.on("exit", (c) => resolve(c)));
}
