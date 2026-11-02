// #84 part 2: doorbell liveness is the heartbeat only the doorbell writes —
// .agent-bridge/doorbell/<seat>.json (extension pid, window, timestamp) —
// never the MCP seat record. In the incident the worker's seat record was
// written by its MCP server (productVia "client-name"), so doctor said OK
// while the doorbell sat idle all day.
//
// Cases (the issue's own test spec):
//   1. a seat record written by the MCP server alone, with no doorbell
//      heartbeat, gives doctor a WARN that says "doorbell idle", and `agents`
//      marks the seat doorbell "idle" while it still shows alive;
//   2. with a fresh doorbell heartbeat, doctor is OK;
//   3. the heartbeat record carries the extension pid, the window and a
//      timestamp; a stale one (dead pid or old timestamp) is not live.
// All through the built server + the extension's own mailbox copy, the same
// modules `agent-bridge doctor` and `agent-bridge agents` run.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const doctorPath = path.join(root, "server", "build", "doctor.js");
const cli = path.join(root, "cli", "agent-bridge.mjs");

const TESTFORK_POLICY = {
  workspace: "ab84-ws",
  initHosts: ["testfork"],
  hosts: [
    {
      id: "testfork",
      displayName: "Test Fork",
      match: { extensionIds: ["acme.testfork"] },
      defaultSeat: "testfork",
      api: "roo-family",
      mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    },
  ],
};

function makeWs() {
  const ws = mkdtemp("ab-84b-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(TESTFORK_POLICY));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.0", hosts: ["testfork"], at: new Date().toISOString() }));
  return ws;
}

describe("#84 part 2: doorbell liveness is the doorbell's own heartbeat, not the seat record", () => {
  it("an MCP-only seat record (no doorbell heartbeat) gives doctor a WARN saying doorbell idle", async () => {
    const ws = makeWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    // The incident's state: the worker's MCP server wrote the seat record
    // (productVia "client-name"), keeping the seat looking live.
    mb.heartbeat(ws, "testfork", { product: "Test Fork", productVia: "client-name", inbox: "attached" });
    const seat = mb.listAgents(ws, { doorbellSeats: ["testfork"] }).find((a) => a.name === "testfork");
    assert.ok(seat && seat.alive, "the MCP seat record keeps the seat alive (the false live)");
    // `agents` must say the doorbell is idle.
    assert.strictEqual(seat!.doorbell, "idle", "an MCP-only seat shows doorbell idle in agents");
    // And a hook-woken seat is never tagged: it is not supposed to have a doorbell.
    const hooks = mb.listAgents(ws, { doorbellSeats: ["testfork"] }).find((a) => a.name === "claude");
    if (hooks) assert.notStrictEqual(hooks.doorbell, "idle", "a hook-woken seat is not tagged doorbell idle");
    // Doctor must WARN, naming the doorbell as idle — not OK.
    const doctor = await import(pathToFileURL(doctorPath).href);
    const r = doctor.checkDoorbellLive(ws);
    assert.strictEqual(r.status, "WARN", `MCP-only seat must WARN, got: ${r.detail}`);
    assert.match(r.detail, /doorbell idle/, `the WARN names the idle doorbell, got: ${r.detail}`);
    // And no doorbell heartbeat was ever written.
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "doorbell", "testfork.json")), "no doorbell heartbeat record exists");
  });

  it("with a fresh doorbell heartbeat, doctor is OK and agents says doorbell live", async () => {
    const ws = makeWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    mb.heartbeat(ws, "testfork", { product: "Test Fork", productVia: "client-name" });
    // The doorbell beats: its own record, this process's pid, its window.
    mb.beatDoorbell(ws, "testfork", "window-ab84");
    const seat = mb.listAgents(ws, { doorbellSeats: ["testfork"] }).find((a) => a.name === "testfork");
    assert.strictEqual(seat!.doorbell, "live", "a fresh heartbeat makes the doorbell live in agents");
    const doctor = await import(pathToFileURL(doctorPath).href);
    const r = doctor.checkDoorbellLive(ws);
    assert.strictEqual(r.status, "OK", r.detail);
  });

  it("the heartbeat records the extension pid, the window and a timestamp; a stale one is not live", async () => {
    const ws = makeWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    const hb = mb.beatDoorbell(ws, "testfork", "window-ab84", process.pid, new Date());
    assert.strictEqual(hb.seat, "testfork");
    assert.strictEqual(hb.pid, process.pid, "the heartbeat carries the extension host's pid");
    assert.strictEqual(hb.window, "window-ab84", "the heartbeat carries the window id");
    assert.ok(Number.isFinite(Date.parse(hb.at)), "the heartbeat carries a timestamp");
    assert.strictEqual(mb.doorbellState(ws, "testfork"), "live");
    // Stale by age: an old timestamp (a window closed long ago) is not live,
    // even with the pid still running.
    const stale = new Date(Date.now() - 10 * DOORBELL_STALE_MS());
    mb.beatDoorbell(ws, "testfork", "window-ab84", process.pid, stale);
    assert.strictEqual(mb.doorbellState(ws, "testfork"), "idle", "an old heartbeat is idle");
    // Stale by pid: a dead extension host is not live, however fresh the file.
    mb.beatDoorbell(ws, "testfork", "window-ab84", -999999, new Date());
    assert.strictEqual(mb.doorbellState(ws, "testfork"), "idle", "a dead-pid heartbeat is idle");
    // Nothing at all: no opinion (unless the caller knows the seat is alive).
    fs.rmSync(path.join(ws, ".agent-bridge", "doorbell"), { recursive: true, force: true });
    assert.strictEqual(mb.doorbellState(ws, "testfork"), undefined);
    assert.strictEqual(mb.doorbellState(ws, "testfork", { seatAlive: true }), "idle");
  });

  it("session-start's Agents line shows [doorbell idle] for an MCP-only seat, and live with a heartbeat", async () => {
    const ws = makeWs();
    const mb = await import(pathToFileURL(mailboxPath).href);
    mb.heartbeat(ws, "testfork", { product: "Test Fork", productVia: "client-name" });
    const env = { ...process.env, AGENT_BRIDGE_NAME: "claude", AGENT_BRIDGE_HOST_PROBE: "0", CLAUDE_PROJECT_DIR: ws } as Record<string, string>;
    const out1 = execFileSync(process.execPath, [cli, "--workspace", ws, "session-start"], { encoding: "utf8", env });
    assert.match(out1, /doorbell idle/, `session-start names the idle doorbell, got: ${out1}`);
    mb.beatDoorbell(ws, "testfork", "window-ab84");
    const out2 = execFileSync(process.execPath, [cli, "--workspace", ws, "session-start"], { encoding: "utf8", env });
    assert.doesNotMatch(out2, /doorbell idle/, `a live doorbell is not called idle, got: ${out2}`);
  });
});

/** The extension copy's exported constant; avoids repeating the literal. */
function DOORBELL_STALE_MS(): number {
  return 3 * 5000;
}
