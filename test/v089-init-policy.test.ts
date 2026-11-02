// #89 (Windows seat / lead, 2026-10-31):
// 1. init can set the policy lead and the worker modes (--lead,
//    --workers-git, --workers-shell), validated by validatePolicy; a bad
//    value is refused (exit 64), a good one lands in policy.json.
// 2. init warns when the workspace ends up with no lead (decide depends on it).
// 3. A tracked host config holding servers other than agent-bridge's is NOT
//    git-ignored, and the WARN names it; the lead decides through its review
//    gate. A config the bridge alone owns still gets the ignore line.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

/** A workspace with a seeded runtime, so init is not fresh-install. */
function seededWorkspace(): string {
  const ws = mkdtemp("ab-89-ws-");
  const runtime = path.join(ws, ".agent-bridge", "runtime", version);
  fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(runtime, "server", "build", "front.js"), "");
  fs.writeFileSync(path.join(runtime, "server", "build", "index.js"), "");
  return ws;
}

import { spawnSync } from "node:child_process";
const runCli = (args: string[], env: Record<string, string>) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

describe("#89: init sets the policy lead and worker modes; tracked shared configs are not git-ignored", () => {
  it("init --lead writes it into policy.json; a bad value is refused", () => {
    const home = mkdtemp("ab-89-home-");
    const ws = seededWorkspace();
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    delete env.AGENT_BRIDGE_ORIGIN;
    // Bad seat name: refused by validatePolicy (SEAT_RE), exit 64.
    const bad = runCli(["init", ws, "--hosts", "claude-code", "--lead", "Not A Seat"], env);
    assert.strictEqual(bad.code, 64, `bad --lead refused: ${bad.out}`);
    assert.match(bad.out, /lead/i, `the refusal names the lead: ${bad.out}`);
    // Bad workers.git mode: refused too.
    const badMode = runCli(["init", ws, "--hosts", "claude-code", "--workers-git", "sometimes"], env);
    assert.strictEqual(badMode.code, 64, `bad --workers-git refused: ${badMode.out}`);
    // Good values: written to policy.json.
    const good = runCli(["init", ws, "--hosts", "claude-code", "--lead", "bob-briefcase", "--workers-git", "commit-only", "--workers-shell", "plain-only"], env);
    assert.strictEqual(good.code, 0, good.out);
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    assert.strictEqual(pol.lead, "bob-briefcase", `lead written: ${JSON.stringify(pol)}`);
    assert.deepStrictEqual(pol.workers, { git: "commit-only", shell: "plain-only" }, `worker modes written: ${JSON.stringify(pol)}`);
  }, 60000);

  it("init warns when no lead is set; --lead silences the warning", () => {
    const home = mkdtemp("ab-89-home2-");
    const ws = seededWorkspace();
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    delete env.AGENT_BRIDGE_ORIGIN;
    const noLead = runCli(["init", ws, "--hosts", "claude-code"], env);
    assert.strictEqual(noLead.code, 0, noLead.out);
    assert.match(noLead.out, /WARN: no policy lead/i, `the WARN names the missing lead: ${noLead.out}`);
    const ws2 = seededWorkspace();
    const withLead = runCli(["init", ws2, "--hosts", "claude-code", "--lead", "bob-briefcase"], env);
    assert.strictEqual(withLead.code, 0, withLead.out);
    assert.ok(!/WARN: no policy lead/i.test(withLead.out), `no WARN with --lead: ${withLead.out}`);
  }, 60000);

  it("a tracked .mcp.json with another server is not git-ignored, and the WARN names it", () => {
    const home = mkdtemp("ab-89-home3-");
    const ws = seededWorkspace();
    // A git repo tracking a .mcp.json that holds another server.
    git(ws, "init", "-q");
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "other-tool": { command: "node", args: ["other.js"] } } }));
    git(ws, "add", ".mcp.json");
    git(ws, "commit", "-qm", "shared config");
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    delete env.AGENT_BRIDGE_ORIGIN;
    const r = runCli(["init", ws, "--hosts", "claude-code"], env);
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /WARN: \.mcp\.json is tracked/i, `the WARN names the tracked shared config: ${r.out}`);
    const gi = fs.readFileSync(path.join(ws, ".gitignore"), "utf8");
    assert.ok(!/^\.mcp\.json$/m.test(gi), `.mcp.json is NOT git-ignored: ${gi}`);
    // The bridge-owned mailbox line is still there.
    assert.match(gi, /^\.agent-bridge\/$/m, `the mailbox line is present: ${gi}`);
  }, 60000);
});
