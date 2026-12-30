// The approval watcher starts with the bridge, once per workspace, and approves
// Python test runs with the setup scripts and settings the owner listed.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { mkdtemp } from "./helpers/temp-dir.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const daemon = await import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
const auto = require(path.join(root, "extension", "approval-autostart.js"));

const worktree = path.resolve("/work/tree");
const setup = path.resolve("/shared tools/env.sh");
const config = { ...daemon.loadDaemonConfig("/none"), setupScripts: [setup], testEnv: { TEST_DB: ["db://localhost/test_db"], ADMIN: ["host=localhost port=1"] } };
const judge = (command: string, over = {}) => daemon.judgeCommand({ worktree, workspace: worktree, config: { ...config, ...over } }, command).action;

describe("approval daemon: Python test runs", () => {
  const cases: [string, string][] = [
    ["approve", "python -m pytest tests/test_a.py -q"],
    ["approve", "python3 -m pytest tests/test_a.py::test_b -q -p no:cacheprovider --tb=short"],
    ["approve", `source "${setup}" && env TEST_DB=db://localhost/test_db ADMIN='host=localhost port=1' python -m pytest tests/test_a.py -q`],
    ["approve", `cd "${worktree}" && . "${setup}" && python -m pytest tests -k "a or b"`],
    ["queue", "python -m pytest tests -p my_plugin"],
    ["queue", "python -m pytest tests --junitxml=out.xml"],
    ["queue", "python -c 'print(1)'"],
    ["queue", "python script.py"],
    ["queue", "env TEST_DB=db://localhost/live_db python -m pytest tests"],
    ["queue", "env OTHER=1 python -m pytest tests"],
    ["queue", "env TEST_DB=db://localhost/test_db python script.py"],
    ["reject", "source /elsewhere/env.sh && python -m pytest tests"],
    ["reject", "python -m pytest /elsewhere/test_a.py"],
    ["reject", "python -m pytest ../../other/test_a.py"],
  ];
  for (const [want, command] of cases) it(`${want}: ${command}`, () => assert.equal(judge(command), want));
  it("a setup script is not approved until the owner lists it", () => assert.notEqual(judge(`source "${setup}"`, { setupScripts: [] }), "approve"));
});

describe("approval watcher: on by default", () => {
  const fake = () => { const calls: any[] = []; const spawn = (...a: any[]) => { calls.push(a); const c: any = new EventEmitter(); c.pid = process.pid; c.stderr = new EventEmitter(); c.kill = () => { c.killed = true; }; calls.push(c); return c; }; return { calls, spawn }; };
  const workspace = () => { const ws = mkdtemp("approval-on-"); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); return ws; };
  const releaseDir = path.join(root, "extension");

  it("the shipped policy and the built-in defaults both have it on", () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "policies", "approval-daemon.json"), "utf8")).enabled, true);
    assert.equal(daemon.loadDaemonConfig("/none").enabled, true);
  });
  it("starts once: a second window finds it running", () => {
    const ws = workspace(), f = fake(), log: string[] = [];
    const first = auto.startApprovalWatch({ ws, releaseDir, config: {}, log: (t: string) => log.push(t), spawn: f.spawn });
    assert.equal(first.started, true);
    assert.deepEqual(f.calls[0][1].slice(1), ["--workspace", ws, "approval-watch"]);
    const second = auto.startApprovalWatch({ ws, releaseDir, config: {}, log: () => {}, spawn: f.spawn });
    assert.equal(second.started, false);
    assert.match(second.reason, /already running/);
    first.stop();
    assert.equal(fs.existsSync(auto.pidFile(ws)), false);
  });
  it("enabled: false in the workspace file turns it off", () => {
    const ws = workspace(), f = fake();
    fs.writeFileSync(path.join(ws, ".agent-bridge", "approval-daemon.json"), JSON.stringify({ enabled: false }));
    assert.equal(auto.startApprovalWatch({ ws, releaseDir, config: daemon.loadDaemonConfig(ws), log: () => {}, spawn: f.spawn }).started, false);
    assert.equal(f.calls.length, 0);
  });
  it("a stale pid file does not block it, and an exit is reported", () => {
    const ws = workspace(), f = fake(), log: string[] = [];
    fs.writeFileSync(auto.pidFile(ws), "999999999");
    assert.equal(auto.startApprovalWatch({ ws, releaseDir, config: {}, log: (t: string) => log.push(t), spawn: f.spawn }).started, true);
    f.calls[1].emit("exit", 1, null);
    assert.match(log.at(-1)!, /stopped \(code 1\); prompts now wait for a person/);
    assert.equal(fs.existsSync(auto.pidFile(ws)), false);
  });
});
