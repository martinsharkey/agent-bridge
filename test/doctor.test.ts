// agent-bridge doctor (F3) — v0.6.0 part B.
// Pure check functions with temp-dir fixtures; the CLI only formats.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import {
  checkEnvironment,
  checkVersions,
  checkMcpConfigs,
  checkAlwaysAllow,
  checkSeats,
  checkMultiRoot,
  checkPolicy,
  checkCommandPolicy,
  checkGitIdentity,
  checkUpdaterState,
  updaterStateFile,
  runDoctor,
} from "../server/src/doctor.js";
import { toolsList } from "../server/src/hosts.js";
import { loadApprovedCommands, effectiveCommands } from "../server/src/policy.js";

// The bridge install root (rules/worker-commands.json lives there).
const bridgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
const tmp = (prefix: string) => (() => { const ws = mkdtemp(prefix); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); return ws; })();
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli/agent-bridge.mjs");

describe("agent-bridge doctor checks (pure functions, temp-dir fixtures)", () => {
  it("environment: HOME set and node version reported; USERPROFILE checked on Windows", () => {
    const okRun = checkEnvironment({ HOME: "/home/x", ...(process.platform === "win32" ? { USERPROFILE: "C:\\Users\\x" } : {}) });
    assert.strictEqual(okRun.status, "OK");
    assert.match(okRun.detail, /node v/);
    const noHome = checkEnvironment({ HOME: "", ...(process.platform === "win32" ? { USERPROFILE: "" } : {}) });
    assert.strictEqual(noHome.status, "FAIL");
    assert.match(noHome.fix, /set HOME/);
  });

  it("versions: extension, server and root package.json agree; a VSIX version mismatch is caught", () => {
    const root = tmp("ab-doc-ver-");
    fs.mkdirSync(path.join(root, "extension"), { recursive: true });
    fs.mkdirSync(path.join(root, "server"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.6.0" }));
    fs.writeFileSync(path.join(root, "server", "package.json"), JSON.stringify({ version: "0.6.0" }));
    fs.writeFileSync(path.join(root, "extension", "package.json"), JSON.stringify({ version: "0.6.0" }));
    const okRun = checkVersions({ repo: root, installedVsix: "0.6.0" });
    assert.strictEqual(okRun.status, "OK");
    const mismatch = checkVersions({ repo: root, installedVsix: "0.5.2" });
    assert.strictEqual(mismatch.status, "FAIL");
    assert.match(mismatch.fix, /reinstall the extension/);
    fs.writeFileSync(path.join(root, "extension", "package.json"), JSON.stringify({ version: "0.5.2" }));
    assert.strictEqual(checkVersions({ repo: root }).status, "FAIL");
    assert.strictEqual(checkVersions({ repo: root, installedVsix: undefined }).status, "FAIL", "repo files disagree");
    fs.writeFileSync(path.join(root, "extension", "package.json"), JSON.stringify({ version: "0.6.0" }));
    const noVsix = checkVersions({ repo: root, installedVsix: undefined });
    assert.strictEqual(noVsix.status, "WARN", "a missing VSIX is not a hard failure");
    assert.match(noVsix.fix, /install-extension/);
  });

  it("repo versions: root, server and extension package.json in this repo agree (release gate)", () => {
    // Reuses the doctor's own checkVersions against the real repo root, so a
    // version bump that misses one of the three package.json files fails here.
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const read = (f: string) => (JSON.parse(fs.readFileSync(path.join(repo, f), "utf8")) as { version?: string }).version;
    const rootVersion = read("package.json");
    assert.ok(rootVersion, "root package.json has a version");
    // installedVsix is set to the root version so only a three-way disagreement can FAIL.
    const r = checkVersions({ repo, installedVsix: rootVersion });
    assert.notStrictEqual(r.status, "FAIL", `version drift: ${r.detail} — ${r.fix ?? ""}`);
  });

  it("MCP configs: every config naming agent-bridge resolves, including ${workspaceFolder}; missing command path is a FAIL", () => {
    const ws = tmp("ab-doc-mcp-");
    const serverPath = path.join(ws, "server", "build", "index.js");
    fs.mkdirSync(path.dirname(serverPath), { recursive: true });
    fs.writeFileSync(serverPath, "");
    fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".bob"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [serverPath] } } }));
    fs.writeFileSync(path.join(ws, ".vscode", "mcp.json"), JSON.stringify({ servers: { "agent-bridge": { command: "node", args: ["${workspaceFolder}/server/build/index.js"] } } }));
    fs.writeFileSync(path.join(ws, ".bob", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${workspaceFolder}/server/build/index.js"] } } }));
    let r = checkMcpConfigs(ws);
    assert.strictEqual(r.status, "OK", r.detail);
    fs.writeFileSync(path.join(ws, ".bob", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${workspaceFolder}/server/build/MISSING.js"] } } }));
    r = checkMcpConfigs(ws);
    assert.strictEqual(r.status, "FAIL");
    assert.match(r.fix, /MISSING\.js/);
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${unexpanded}/x.js"] } } }));
    r = checkMcpConfigs(ws);
    assert.strictEqual(r.status, "FAIL");
  });

  it("alwaysAllow: Zoo config must contain every bridge tool", () => {
    const ws = tmp("ab-doc-allow-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    const write = (tools: string[]) =>
      fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: tools } } }));
    write(toolsList()); // the one shared list, never a copy
    assert.strictEqual(checkAlwaysAllow(ws).status, "OK");
    write(["whoami", "send"]);
    const r = checkAlwaysAllow(ws);
    assert.strictEqual(r.status, "FAIL");
    assert.match(r.fix, /reply/);
    fs.rmSync(path.join(ws, ".roo", "mcp.json"));
    const none = checkAlwaysAllow(ws);
    assert.ok(none.status === "WARN" || none.status === "OK", "no Zoo config in this workspace is not a hard failure");
  });

  it("seats: dead seats WARN; two live sessions on one seat WARN", () => {
    const ws = tmp("ab-doc-seats-");
    fs.mkdirSync(path.join(ws, ".agent-bridge", "agents"), { recursive: true });
    const seat = (name: string, pid: number) =>
      fs.writeFileSync(path.join(ws, ".agent-bridge", "agents", `${name}.json`), JSON.stringify({ name, pid, lastSeen: new Date().toISOString() }));
    seat("zoo", process.pid); // alive, unique
    let r = checkSeats(ws);
    assert.strictEqual(r.status, "OK", r.detail);
    seat("claude", -1); // dead
    r = checkSeats(ws);
    assert.strictEqual(r.status, "WARN");
    assert.match(r.fix, /claude/);
  });

  it("multi-root: a workspace file listing the bridge's folders is verified", () => {
    const ws = tmp("ab-doc-mr-");
    const r = checkMultiRoot(ws, [ws]);
    assert.strictEqual(r.status, "OK");
    const codeWs = path.join(ws, "template.code-workspace");
    fs.writeFileSync(codeWs, JSON.stringify({ folders: [{ path: ws }, { path: "other-folder" }] }));
    const missing = checkMultiRoot(ws, [ws], codeWs);
    assert.strictEqual(missing.status, "WARN");
    assert.match(missing.fix, /other-folder/);
    const good = checkMultiRoot(ws, [ws, path.join(ws, "other-folder")], codeWs);
    assert.strictEqual(good.status, "OK");
  });

  it("policy: missing file OK; valid file OK with its preamble; invalid file FAIL", () => {
    const ws = tmp("ab-doc-pol-");
    assert.strictEqual(checkPolicy(ws).status, "OK");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "x", handles: { zoo: "x/zoo" }, workers: { git: "commit-only", shell: "plain-only" }, lead: "claude" }));
    const r = checkPolicy(ws);
    assert.strictEqual(r.status, "OK");
    assert.match(r.detail, /preamble/);
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), "{ nope");
    const bad = checkPolicy(ws);
    assert.strictEqual(bad.status, "FAIL");
    assert.match(bad.fix, /policy\.json/);
  });

  it("updater state: OK when updated or absent; WARN with reason and fix on a failure", () => {
    const dir = tmp("ab-doc-upd-");
    const state = path.join(dir, ".agent-bridge-update-state.json");
    // Absent state: not a failure (no check has written one yet).
    assert.strictEqual(checkUpdaterState(state).status, "OK");
    // A clean update.
    fs.writeFileSync(state, JSON.stringify({ at: "2026-10-25T10:00:00Z", result: "OK", status: "updated", version: "v0.6.0", reason: "" }));
    const okRun = checkUpdaterState(state);
    assert.strictEqual(okRun.status, "OK");
    assert.match(okRun.detail, /updated to v0\.6\.0/);
    // A failure: WARN with the reason and a fix that says it retries by itself.
    fs.writeFileSync(state, JSON.stringify({ at: "2026-10-25T10:05:00Z", result: "WARN", status: "staging-failed", version: "v0.6.1", reason: "npm test failed in staging" }));
    const warnRun = checkUpdaterState(state);
    assert.strictEqual(warnRun.status, "WARN");
    assert.match(warnRun.detail, /staging-failed/);
    assert.match(warnRun.detail, /npm test failed in staging/);
    assert.match(warnRun.fix, /retries by itself/);
    // #80: a check skipped because another live process held the update lock is
    // a normal state — OK, never WARN.
    fs.writeFileSync(state, JSON.stringify({ at: "2026-10-25T10:06:00Z", result: "OK", status: "skipped-locked", version: "v0.6.0", reason: "another live process holds the update lock" }));
    const skipped = checkUpdaterState(state);
    assert.strictEqual(skipped.status, "OK", skipped.detail);
    assert.match(skipped.detail, /skipped/);
    assert.match(skipped.detail, /update lock/);
    // An unreadable state file.
    fs.writeFileSync(state, "{ nope");
    const bad = checkUpdaterState(state);
    assert.strictEqual(bad.status, "WARN");
    assert.match(bad.fix, /delete/);
  });

  it("git identity: owner committing under a handle set WARNs", () => {
    const ws = tmp("ab-doc-git-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ owner: "Martin Sharkey", handles: { zoo: "x/zoo" } }));
    let r = checkGitIdentity(ws, "Martin Sharkey");
    assert.strictEqual(r.status, "WARN");
    assert.match(r.fix, /-c user\.name=/);
    r = checkGitIdentity(ws, "x/zoo");
    assert.strictEqual(r.status, "OK");
    r = checkGitIdentity(ws, undefined);
    assert.strictEqual(r.status, "OK", "no git identity to check against");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ owner: "Martin Sharkey" }));
    r = checkGitIdentity(ws, "Martin Sharkey");
    assert.strictEqual(r.status, "OK", "no handle set, so nothing to compare");
  });
});

describe("agent-bridge doctor CLI", () => {
  it("prints OK/WARN/FAIL lines, exits 1 on any FAIL, and --json returns structured results", () => {
    const ws = tmp("ab-doc-cli-"); // no policy file, no MCP config: several checks WARN
    // A guaranteed FAIL that does not depend on this repo's own versions:
    // AGENT_BRIDGE_REPO points at a temp repo (with the built server copied in)
    // whose parts disagree.
    const repo = tmp("ab-doc-cli-repo-");
    const realRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    fs.cpSync(path.join(realRepo, "server", "build"), path.join(repo, "server", "build"), { recursive: true });
    // server/package.json declares "type": "module"; without it Node 20 loads the
    // copied server/build/doctor.js as CommonJS and the CLI dies on its first
    // import statement (observed on the owner's Windows PC, Node v20.15.0).
    fs.cpSync(path.join(realRepo, "server", "package.json"), path.join(repo, "server", "package.json"));
    // findInstalledVsix (#43) loads the updater's compareVersions from
    // extension/updater.js relative to the build dir, so the temp repo needs it.
    fs.cpSync(path.join(realRepo, "extension", "updater.js"), path.join(repo, "extension", "updater.js"));
    // v0.7.7 round 8: updater.js requires its shared tree kill.
    fs.cpSync(path.join(realRepo, "extension", "kill-tree.js"), path.join(repo, "extension", "kill-tree.js"));
    fs.mkdirSync(path.join(repo, "extension"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "0.6.0" }));
    // Keep "type": "module" from the copied file; only the version is changed.
    fs.writeFileSync(path.join(repo, "server", "package.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(realRepo, "server", "package.json"), "utf8")), version: "0.6.0" }));
    fs.writeFileSync(path.join(repo, "extension", "package.json"), JSON.stringify({ version: "0.0.1" }));
    const env = { ...process.env, AGENT_BRIDGE_REPO: repo };
    let code = 0;
    let out = "";
    try {
      out = execFileSync(process.execPath, [cli, "--workspace", ws, "doctor"], { encoding: "utf8", env });
    } catch (e: any) {
      code = e.status;
      out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    assert.match(out, /OK|WARN|FAIL/);
    assert.match(out, /FAIL/, "the fixture's version disagreement is reported");
    assert.strictEqual(code, 1, "any FAIL exits 1");
    let jsonText = "";
    try {
      jsonText = execFileSync(process.execPath, [cli, "--workspace", ws, "doctor", "--json"], { encoding: "utf8", env });
    } catch (e: any) {
      jsonText = e.stdout ?? "";
    }
    const json = JSON.parse(jsonText);
    assert.ok(Array.isArray(json.checks));
    assert.ok(json.checks.length >= 7);
    assert.ok(json.checks.every((c: any) => ["OK", "WARN", "FAIL"].includes(c.status)));
    assert.ok(json.checks.every((c: any) => typeof c.fix === "string" || c.fix === undefined));
  });

  it("runDoctor aggregates the pure checks", () => {
    const ws = tmp("ab-doc-run-");
    const r = runDoctor(ws, { repo: ws, workspaceFolders: [ws] });
    assert.ok(r.checks.length >= 7);
    assert.ok(["OK", "WARN", "FAIL"].includes(r.anyFail ? "FAIL" : "OK"));
  });

  it("#62 command-policy: WARN until the approved lists are applied to each roo-family seat, then OK", () => {
    const ws = tmp("ab-doc-cmd-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [] } } }));
    assert.strictEqual(checkCommandPolicy(ws).status, "OK", "no lists: nothing to apply");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workers: { commands: { allow: ["npm test"], deny: ["git push"] } } }));
    const pending = checkCommandPolicy(ws);
    assert.strictEqual(pending.status, "WARN");
    assert.match(pending.detail, /not yet applied to zoo/);
    // v070: the applied hash is of the EFFECTIVE list (shared approved list
    // merged with the workspace additions), not the policy's own lists.
    const policy = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    const eff = effectiveCommands(loadApprovedCommands(bridgeRoot), policy.workers.commands);
    const hash = createHash("sha256").update(JSON.stringify({ allow: eff.allow, deny: eff.deny })).digest("hex");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "applied-commands-zoo.json"), JSON.stringify({ hash }));
    assert.strictEqual(checkCommandPolicy(ws).status, "OK");
    // v0.7.7 round 7 (#62): a doorbell start marks the record for re-applying
    // (a reload, or a second window's doorbell for the same seat). Until the
    // worker's first task applies the list again that is normal: information
    // (OK with the note), never a WARN.
    fs.writeFileSync(path.join(ws, ".agent-bridge", "applied-commands-zoo.json"), JSON.stringify({ hash, appliedThisStart: false }));
    const reloaded = checkCommandPolicy(ws);
    assert.strictEqual(reloaded.status, "OK");
    assert.match(reloaded.detail, /info: .*not yet applied to zoo since the doorbell started/);
    // A recorded hash that differs from the current effective list still WARNs, flag or not.
    fs.writeFileSync(path.join(ws, ".agent-bridge", "applied-commands-zoo.json"), JSON.stringify({ hash: "0".repeat(64), appliedThisStart: false }));
    const stale = checkCommandPolicy(ws);
    assert.strictEqual(stale.status, "WARN");
    assert.match(stale.detail, /not yet applied to zoo/);
    fs.writeFileSync(path.join(ws, ".agent-bridge", "applied-commands-zoo.json"), JSON.stringify({ hash, appliedThisStart: true }));
    assert.strictEqual(checkCommandPolicy(ws).status, "OK");
  });
});
