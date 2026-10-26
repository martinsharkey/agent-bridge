import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync, spawn } from "node:child_process";
import { sendMessage, readInbox, writeInitMarker, cancelRequest } from "../server/src/mailbox.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli/agent-bridge.mjs");
const fixture = path.join(root, "test/fixtures/codex-queue.mjs");
const scratch = path.join(root, "tmp/codex-wake-tests");
fs.mkdirSync(scratch, { recursive: true });
const thread = "00000000-0000-4000-8000-000000000001";
const otherThread = "00000000-0000-4000-8000-000000000002";
function workspace() {
  const ws = fs.mkdtempSync(path.join(scratch, "workspace-"));
  writeInitMarker(ws, { hosts: [], via: "init" });
  return ws;
}
function options(ws: string, extra: Record<string, string> = {}) {
  return {
    cwd: root, encoding: "utf8" as const, timeout: 5000,
    env: { ...process.env, AGENT_BRIDGE_NAME: "test-agent", TEST_CODEX_QUEUE_LOG: path.join(ws, "queue.log"),
      NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`, ...extra },
  };
}
function run(ws: string, args: string[] = [], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, "--workspace", ws, "codex-listen", "--thread", thread,
    "--codex-bin", process.execPath, "--once", ...args], options(ws, extra));
}
function calls(ws: string) {
  const p = path.join(ws, "queue.log");
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
}
const output = (r: ReturnType<typeof run>) => r.stdout + r.stderr;
const stateFile = (ws: string) => path.join(ws, ".agent-bridge/delivery/test-agent/codex-queue.json");

describe("Codex wake adapter through real CLI", () => {
  it("queues intact direct text to the exact session without acknowledging or replaying it", () => {
    const ws = workspace();
    const body = 'Keep `code` and $(not-a-command) intact; "quotes"\nsecond line';
    const m = sendMessage(ws, "lead", "test-agent", body);
    const r = run(ws);
    assert.equal(r.status, 0, output(r));
    const args = calls(ws)[0].args;
    assert.deepEqual(args.slice(0, 4), ["queue", "--thread", thread, "--message"]);
    assert.equal(JSON.parse(args[4].split("\n\n").at(-1)).body, body);
    assert.ok(args[4].includes(m.id));
    assert.ok(args[4].includes("lead"));
    assert.ok(args[4].includes(ws));
    assert.equal(readInbox(ws, "test-agent").length, 1, "queue handoff is not inbox acknowledgement");
    const again = run(ws);
    assert.equal(again.status, 0, output(again));
    assert.equal(calls(ws).length, 1);
  });

  it("does not wake for broadcasts, other seats/workspaces, cancelled requests or refusals", () => {
    const ws = workspace(), other = workspace();
    sendMessage(ws, "lead", "*", "broadcast");
    sendMessage(ws, "lead", "other", "elsewhere");
    sendMessage(other, "lead", "test-agent", "different workspace");
    const cancelled = sendMessage(ws, "lead", "test-agent", "cancel this");
    cancelRequest(ws, "lead", cancelled.id);
    // A recorded policy refusal is informational, never a new task.
    const p = path.join(ws, ".agent-bridge/messages/refusal.json");
    fs.writeFileSync(p, JSON.stringify({ id: "refused", to: "test-agent", from: "agent-bridge", refusal: true, body: "REFUSED" }));
    const r = run(ws);
    assert.equal(r.status, 0, output(r));
    assert.equal(calls(ws).length, 0);
  });

  it("delivers direct replies too", () => {
    const ws = workspace();
    sendMessage(ws, "lead", "test-agent", "the answer", { replyTo: "earlier-question" });
    const r = run(ws);
    assert.equal(r.status, 0, output(r));
    assert.ok(calls(ws)[0].args[4].includes("earlier-question"));
  });

  it("baselines only once, so downtime messages are not lost on restart", () => {
    const ws = workspace();
    sendMessage(ws, "lead", "test-agent", "old backlog");
    let r = run(ws, ["--from-now"]);
    assert.equal(r.status, 0, output(r));
    assert.equal(calls(ws).length, 0);
    sendMessage(ws, "lead", "test-agent", "arrived while stopped");
    r = run(ws, ["--from-now"]);
    assert.equal(r.status, 0, output(r));
    assert.equal(calls(ws).length, 1);
    assert.ok(calls(ws)[0].args[4].includes("arrived while stopped"));
    assert.equal(readInbox(ws, "test-agent").length, 2);
  });

  for (const mode of ["fail", "hang"]) it(`preserves unresolved ${mode} attempts without automatic replay`, () => {
    const ws = workspace();
    sendMessage(ws, "lead", "test-agent", "one attempt only");
    const r = run(ws, ["--queue-timeout-ms", "250"], { TEST_CODEX_QUEUE_MODE: mode });
    assert.notEqual(r.status, 0, output(r));
    assert.equal(calls(ws).length, 1);
    const retry = run(ws);
    assert.notEqual(retry.status, 0, output(retry));
    assert.match(output(retry), /unresolved/i);
    assert.equal(calls(ws).length, 1);
    assert.equal(readInbox(ws, "test-agent").length, 1);
  });

  it("refuses rebinding, corruption, and missing session IDs", () => {
    const ws = workspace();
    assert.equal(run(ws).status, 0);
    assert.notEqual(run(ws, ["--thread", otherThread]).status, 0);
    fs.writeFileSync(stateFile(ws), "broken state");
    assert.notEqual(run(ws).status, 0);
    const r = spawnSync(process.execPath, [cli, "--workspace", workspace(), "codex-listen", "--once"], options(ws));
    assert.notEqual(r.status, 0);
    assert.equal(calls(ws).length, 0);
  });

  it("refuses an uninitialised workspace without creating a stray mailbox", () => {
    const ws = fs.mkdtempSync(path.join(scratch, "uninitialised-"));
    const r = run(ws);
    assert.notEqual(r.status, 0);
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge")));
  });

  it("passes an explicit remote endpoint as an argument, without changing model or permissions", () => {
    const ws = workspace();
    sendMessage(ws, "lead", "test-agent", "remote delivery");
    const r = run(ws, ["--remote", "unix:///example/control.sock"]);
    assert.equal(r.status, 0, output(r));
    const args = calls(ws)[0].args;
    assert.deepEqual(args.slice(-2), ["--remote", "unix:///example/control.sock"]);
    assert.ok(!args.includes("--model"));
    assert.ok(!args.includes("--dangerously-bypass-approvals-and-sandbox"));
  });

  it("allows only one continuous listener for the workspace seat", async () => {
    const ws = workspace();
    const child = spawn(process.execPath, [cli, "--workspace", ws, "codex-listen", "--thread", thread,
      "--codex-bin", process.execPath], options(ws));
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    const exited = new Promise(resolve => child.once("exit", resolve));
    try {
      const until = Date.now() + 2000;
      while (!stdout.includes('"event":"listening"') && Date.now() < until && child.exitCode === null) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(stdout.includes('"event":"listening"'), stdout + stderr);
      const second = run(ws);
      assert.notEqual(second.status, 0);
      assert.match(output(second), /listener.*lock/i);
      sendMessage(ws, "lead", "test-agent", "new work");
      const deadline = Date.now() + 2000;
      while (!calls(ws).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(calls(ws).length, 1);
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
    assert.equal(run(ws).status, 0, "graceful stop releases the listener lock");
    assert.equal(calls(ws).length, 1);
  });
});
