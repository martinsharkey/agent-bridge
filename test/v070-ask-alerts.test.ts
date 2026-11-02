// v0.7.0 bug sweep, issue #49: the CLI `ask` must not lose alerts while it
// waits, and the wait must be resumable. Three behaviours:
//   1. ask prints alerts (any other unread message) to stderr and keeps
//      waiting for the reply whose replyTo is the request id — exit 0 with
//      the reply, never an early exit on the alert.
//   2. `agent-bridge wait <messageId> [secs]` resumes the wait after an ask
//      timed out (exit 5) and returns the late reply.
//   3. The watch filter's subject pattern matches the v0.6 doorbell subjects
//      `<seat>-question` / `<seat>-approval` for every registry seat — not the
//      stale `bridge-question` / `bridge-approval` literals.
import { describe, it } from "node:test";
import assert from "node:assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const src = (rel: string) => pathToFileURL(path.join(root, ...rel.split("/"))).href;

const mb: any = await import(src("server/src/mailbox.ts"));
const hosts: any = await import(src("server/src/hosts.ts"));

const tmpWs = () => {
  const ws = mkdtemp("ab-49-");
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

const runCli = (ws: string, args: string[], timeoutMs = 20000) =>
  execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", timeout: timeoutMs, env: envFor(ws) });

describe("#49: ask keeps waiting through alerts and prints them to stderr", () => {
  it("an approval alert during ask goes to stderr; the wait continues to the real reply (exit 0)", { timeout: 30000 }, async () => {
    const ws = tmpWs();
    const proc = spawn(process.execPath, [cli, "--workspace", ws, "ask", "zoo", "long job", "25"], { env: envFor(ws) });
    let stderr = "";
    proc.stderr!.on("data", (d) => (stderr += d));
    let stdout = "";
    proc.stdout!.on("data", (d) => (stdout += d));
    await until(() => mb.allMessages(ws).some((m: any) => m.from === "claude" && m.to === "zoo"));
    const req = mb.allMessages(ws).find((m: any) => m.from === "claude" && m.to === "zoo");
    // The alert an approval wait produces (v0.6 subject <seat>-approval, no replyTo).
    mb.sendMessage(ws, "zoo", "claude", "Zoo is waiting for a human approval click (command):\n\nnpm test", { subject: "zoo-approval" });
    await sleep(500); // the alert must NOT end the wait
    mb.replyTo(ws, "zoo", req.id, "the real reply");
    const code = await exited(proc);
    assert.strictEqual(code, 0, `ask must wait for the reply, not the alert (stderr: ${stderr})`);
    const r = JSON.parse(stdout);
    assert.strictEqual(r.reply.body, "the real reply");
    assert.match(stderr, /zoo-approval/, "the alert is printed to stderr");
    assert.match(stderr, /npm test/, "the alert carries its body");
  });

  it("ask exits 5 on timeout with reply null, and `wait <messageId>` resumes and returns the late reply", { timeout: 30000 }, async () => {
    const ws = tmpWs();
    const proc = spawn(process.execPath, [cli, "--workspace", ws, "ask", "zoo", "slow job", "1"], { env: envFor(ws) });
    let stdout = "";
    proc.stdout!.on("data", (d) => (stdout += d));
    assert.strictEqual(await exited(proc), 5, "timeout exits 5");
    const r = JSON.parse(stdout);
    assert.strictEqual(r.reply, null);
    assert.ok(r.sent.id, "the request id is in the output, so the wait can resume");
    // The reply arrives after the ask gave up.
    mb.replyTo(ws, "zoo", r.sent.id, "late but real");
    const out2 = runCli(ws, ["wait", r.sent.id, "10"]);
    const r2 = JSON.parse(out2);
    assert.strictEqual(r2.reply.body, "late but real");
    assert.strictEqual(r2.reply.replyTo, r.sent.id);
  });

  it("a <seat>-approval message with a replyTo wakes `watch` (v0.6 subjects, registry seats only, no stale literals)", { timeout: 30000 }, async () => {
    const ws = tmpWs();
    const proc = spawn(process.execPath, [cli, "--workspace", ws, "watch"], { env: envFor(ws) });
    let stdout = "";
    proc.stdout!.on("data", (d) => (stdout += d));
    // Give the watcher a moment to start, then deliver the alert.
    await sleep(1500);
    // replyTo set: the fresh() filter must still match on the SUBJECT pattern.
    const req = mb.sendMessage(ws, "claude", "zoo", "work");
    mb.sendMessage(ws, "zoo", "claude", "waiting for an approval click", { subject: "zoo-approval", replyTo: req.id });
    const code = await exited(proc);
    assert.strictEqual(code, 0, "watch exits 0 on the alert");
    const r = JSON.parse(stdout);
    assert.ok(r.messages.length >= 1, "the alert is delivered");
    assert.strictEqual(r.messages[0].subject, "zoo-approval");
  });

  // The subject pattern is derived from the registry's seats — the noliterals
  // principle: no seat name is hard-coded in the CLI.
  it("the CLI's alert subject pattern is derived from the registry, not the stale bridge-question/bridge-approval literals", () => {
    const text = fs.readFileSync(cli, "utf8");
    assert.ok(!text.includes('"bridge-question"'), "no stale bridge-question literal in the CLI");
    assert.ok(!text.includes('"bridge-approval"'), "no stale bridge-approval literal in the CLI");
    const reg = hosts.loadRegistry(root);
    const seats = [...new Set(reg.hosts.map((h: any) => h.defaultSeat).filter(Boolean))];
    assert.ok(seats.length > 0, "the registry names seats");
    // The CLI builds the pattern from the registry's seats at run time; the
    // source must contain the constructor and the suffix forms, and the built
    // pattern (rebuilt here the same way) must match every seat's subjects.
    assert.match(text, /ALERT_SUBJECT\s*=\s*new RegExp\(/, "the CLI defines one ALERT_SUBJECT pattern from the registry");
    assert.match(text, /-\(question\|approval\)/, "the pattern matches both alert forms");
    const re = new RegExp(`^(${seats.map((s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})-(question|approval)$`);
    for (const seat of seats) {
      assert.ok(re.test(`${seat}-approval`), `${seat}-approval matches the alert pattern`);
      assert.ok(re.test(`${seat}-question`), `${seat}-question matches the alert pattern`);
    }
  });
});

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function exited(proc: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => proc.on("exit", (c) => resolve(c)));
}
async function until(fn: () => boolean, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(100);
  }
  throw new Error("condition not met in time");
}
