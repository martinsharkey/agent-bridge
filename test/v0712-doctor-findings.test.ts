// v0.7.12 Part 4: two doctor findings from the v0.7.11 canary (2026-11-11),
// both against server/src/doctor.ts's own pure checks, on a fake workspace.
//
//   1. updater: doctor read a HOME-style state file (updaterStateFile(home),
//      ".<base>-update-state.json" next to the home folder) while the updater
//      itself writes <ws>/.agent-bridge/runtime/update-state.json — so a
//      workspace holding `{"status":"updates-paused",...}` was reported as
//      "no update state recorded yet". The updater check must read the
//      workspace runtime's update-state.json and name the status.
//   2. doorbell: the doorbell line printed "doorbell seat(s) live: zoo, zoo"
//      — the same default seat recorded for two hosts (two windows of one
//      host, or a recorded host plus a policy initHost with the same seat).
//      Each seat must be reported once.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The same import shape as the other doctor tests (v067-diverged-install):
// direct module import from server/src, the functions under test themselves.
const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.ts")).href);
const { runDoctor, checkUpdaterState } = doctor as typeof import("../server/src/doctor.js");

// A fake workspace: .agent-bridge with the init marker, a testfork-like
// roo-family host recorded, and a runtime holding the updater's state file.
const TESTFORK_POLICY = {
  workspace: "ab712-ws",
  initHosts: ["testfork"],
  hosts: [
    {
      id: "testfork",
      displayName: "Test Fork",
      match: { extensionIds: ["acme.testfork"] },
      defaultSeat: "zoo",
      api: "roo-family",
      mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    },
    // The second recorded host with the SAME default seat: the canary's
    // "zoo, zoo" came from two hosts both reporting the seat zoo live.
    {
      id: "testfork2",
      displayName: "Test Fork Two",
      match: { extensionIds: ["acme.testfork2"] },
      defaultSeat: "zoo",
      api: "roo-family",
      mcpConfig: { path: ".testfork2/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    },
  ],
};

function makeWs(): string {
  const ws = mkdtemp("ab712-doc-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(TESTFORK_POLICY));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.12", hosts: ["testfork", "testfork2"], at: new Date().toISOString() }));
  return ws;
}

function writeUpdaterState(ws: string, state: unknown): void {
  fs.mkdirSync(path.join(ws, ".agent-bridge", "runtime"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "runtime", "update-state.json"), JSON.stringify(state));
}

describe("v0.7.12 Part 4 finding 1: the updater check reads the workspace runtime's update state", () => {
  it("a runtime update-state.json saying updates-paused is named, not reported as no state", () => {
    const ws = makeWs();
    writeUpdaterState(ws, { at: "2026-11-11T09:00:00Z", result: "INFO", status: "updates-paused", version: "v0.7.11", reason: "policy.json updates.paused is true: the updater fetches and stages nothing until it is cleared" });
    // Through runDoctor, the whole check list, the way the CLI runs it.
    const r = runDoctor(ws, { repo: root, workspaceFolders: [ws] });
    const updater = r.checks.find((c) => c.name === "updater");
    assert.ok(updater, "runDoctor produced an updater check");
    // The finding: it said "no update state recorded yet" while the runtime
    // held updates-paused. It must now name that status...
    assert.doesNotMatch(updater.detail, /no update state recorded/, `the updater check must not say no state when the runtime holds updates-paused, got: ${updater.detail}`);
    assert.match(updater.detail, /updates-paused/, `the updater check names the recorded status, got: ${updater.detail}`);
    // ...and the pure check agrees when handed the runtime's own file.
    const pure = checkUpdaterState(path.join(ws, ".agent-bridge", "runtime", "update-state.json"));
    assert.match(pure.detail, /updates-paused/, `the pure check names the recorded status, got: ${pure.detail}`);
  });
});

describe("v0.7.12 Part 4 finding 2: the doorbell check reports each seat once", () => {
  it("two recorded hosts sharing one default seat list it once", async () => {
    const ws = makeWs();
    // The doorbell beats for the shared seat: both hosts then see it live.
    const mb = await import(pathToFileURL(path.join(root, "extension", "mailbox.mjs")).href);
    mb.beatDoorbell(ws, "zoo", "window-ab712");
    const r = runDoctor(ws, { repo: root, workspaceFolders: [ws] });
    const doorbell = r.checks.find((c) => c.name === "doorbell");
    assert.ok(doorbell, "runDoctor produced a doorbell check");
    assert.strictEqual(doorbell.status, "OK", doorbell.detail);
    // The finding: "doorbell seat(s) live: zoo, zoo". The seat appears once.
    assert.match(doorbell.detail, /doorbell seat\(s\) live: zoo$/, `the doorbell line lists the seat once, got: ${doorbell.detail}`);
    assert.ok(!doorbell.detail.includes("zoo, zoo"), `no duplicated seat in the doorbell line, got: ${doorbell.detail}`);
  });
});
