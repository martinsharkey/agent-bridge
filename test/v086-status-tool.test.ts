// #86 (owner, 2026-10-31: "I have no console or ui way of checking agent
// bridge updates or configuration"): the status tool over the bridge and the
// commands registered before the idle return.
// - bridgeStatus (mailbox) reads pure state: server version, the workspace's
//   runtime version, the last update check's record, whether a check waits,
//   the seats with doorbell state, and the policy lead + rulebook hash;
// - the tool is in BRIDGE_TOOLS (hosts.ts), so init's alwaysAllow covers it;
// - the CLI exposes `agent-bridge status`;
// - extension.js registers agentBridge.checkForUpdates and agentBridge.status
//   BEFORE the idle return (a static check: the registrations appear before
//   the `doorbell.start(... ws: null ...)` idle call).
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("#86: the status report over the bridge; commands registered before the idle return", () => {
  it("bridgeStatus reads version, runtime, update state, seats and policy lead", async () => {
    const mb = await import("../server/src/mailbox.js");
    const ws = mkdtemp("ab-86-ws-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.2", hosts: [], at: new Date().toISOString(), via: "init" }));
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "s86", lead: "bob-briefcase", initHosts: [] }));
    // A runtime with an update state record.
    const runtime = path.join(ws, ".agent-bridge", "runtime");
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(path.join(runtime, "0.7.1"), { recursive: true });
    fs.mkdirSync(path.join(runtime, "0.7.2"), { recursive: true });
    fs.writeFileSync(path.join(runtime, "update-state.json"), JSON.stringify({ at: "2026-10-31T15:00:00Z", result: "INFO", status: "staged", version: "v0.7.2" }));
    const st = mb.bridgeStatus(ws);
    const serverPkg = JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8"));
    assert.strictEqual(st.serverVersion, serverPkg.version, `the server version comes from server/package.json: ${JSON.stringify(st)}`);
    assert.deepStrictEqual(st.runtime, { version: "0.7.2" }, `the newest runtime version: ${JSON.stringify(st)}`);
    assert.ok(st.lastUpdateCheck, "the last update check is reported");
    assert.strictEqual(st.lastUpdateCheck!.status, "staged");
    assert.strictEqual(st.policy.lead, "bob-briefcase");
    // updateCheckWaiting is absent without a request, present with one.
    assert.ok(!("updateCheckWaiting" in st), "no waiting check reported when none exists");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "update-check.json"), JSON.stringify({ by: "bob-briefcase", at: new Date().toISOString() }));
    assert.ok(mb.bridgeStatus(ws).updateCheckWaiting, "a waiting check is reported");
  });

  it("the status tool is registered in BRIDGE_TOOLS and exposed by the CLI", async () => {
    const hosts = await import("../server/src/hosts.js");
    assert.ok(hosts.BRIDGE_TOOLS.includes("status"), `BRIDGE_TOOLS carries status: ${hosts.BRIDGE_TOOLS.join(",")}`);
    // The CLI usage line names the status command.
    const cli = fs.readFileSync(path.join(root, "cli", "agent-bridge.mjs"), "utf8");
    assert.match(cli, /cmd === "status"/, "the CLI dispatches status");
    // And it runs: an initialised temp workspace, a seat from env.
    const ws = mkdtemp("ab-86-cli-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.2", hosts: [], at: new Date().toISOString(), via: "init" }));
    const r = spawnSync(process.execPath, [path.join(root, "cli", "agent-bridge.mjs"), "--workspace", ws, "status"], { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_NAME: "zoo" } });
    assert.strictEqual(r.status, 0, `status exits 0: ${r.stdout}${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.ok(out.serverVersion, "the CLI status prints the report");
  });

  // #130: the palette commands are registered on the idle paths only (an
  // attached doorbell registers the same ids). That they exist in an idle
  // window, and never stop an attached doorbell starting, is checked by
  // behaviour in test/v130-shim-command-clash.test.ts; this checks the wiring.
  it("extension.js registers the palette commands on every idle path, before the idle doorbell starts", () => {
    const src = fs.readFileSync(path.join(root, "extension", "extension.js"), "utf8");
    assert.ok(src.includes('"agentBridge.checkForUpdates"'), "checkForUpdates is registered in extension.js");
    assert.ok(src.includes('"agentBridge.status"'), "status is registered in extension.js");
    // Each idle doorbell start (ambiguous, unconfigured, attach-failed) is
    // preceded, within its branch, by registerIdlePalette(context).
    const idleStarts = [...src.matchAll(/await doorbell\.start\(\{ vscode, ws: null[^\n]*\n/g)].map((m) => m.index ?? -1);
    assert.strictEqual(idleStarts.length, 3, "the three idle starts exist");
    for (const at of idleStarts) {
      const branch = src.slice(Math.max(0, at - 1200), at);
      assert.ok(branch.includes("registerIdlePalette(context)"), `the idle start at ${at} registers the palette first`);
    }
    // And never before the workspace branch in activate(): the #130 cause.
    const act = src.indexOf("async function activate(context)");
    const branch = src.indexOf("if (choice.ambiguous.length)", act);
    assert.ok(!src.slice(act, branch).includes("registerCommand("), "activate() registers no command before the workspace branch");
  });
});
