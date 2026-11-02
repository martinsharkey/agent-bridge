// v0.6.8 Part 5 (M5, layout spec §5): a workspace that tracks .mcp.json,
// .roo/mcp.json or .bob/mcp.json containing a home or absolute path fails
// doctor. doctor --fix regenerates the file, git-ignores it, and removes it
// from the index without deleting it (the removal is committed by the
// workspace's lead, through its review gate).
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

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

/** A workspace whose .mcp.json is committed with a ${HOME} agent-bridge path. */
function trackedWorkspace(): string {
  const ws = mkdtemp("ab-m5-");
  git(ws, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.6", hosts: ["claude-code"], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ initHosts: ["claude-code"] }));
  // The fc87184 shape: committed config pointing at ${HOME}.
  fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${HOME}/.agent-bridge/server/build/index.js"] } } }, null, 2) + "\n");
  fs.writeFileSync(path.join(ws, "README.md"), "# project\n");
  git(ws, "add", ".mcp.json", "README.md");
  git(ws, "commit", "-qm", "committed config with a home path (the old rule)");
  return ws;
}

const runCli = (ws: string, args: string[], env: Record<string, string> = {}) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_HOME: root, ...env } }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

describe("v0.6.8 Part 5 (M5): committed host configs with home paths", () => {
  it("a tracked .mcp.json with a ${HOME} agent-bridge path fails doctor", () => {
    const ws = trackedWorkspace();
    const r = runCli(ws, ["doctor", "--json"]);
    assert.strictEqual(r.code, 1, "doctor exits 1");
    const report = JSON.parse(r.out);
    const mcp = (report.checks ?? []).find((c: any) => c.name === "mcp-configs");
    assert.strictEqual(mcp.status, "FAIL", JSON.stringify(mcp));
  });

  it("doctor --fix regenerates the file with no home path, git-ignores it, and removes it from the index without deleting it", () => {
    // #102: the regenerated config points at the workspace runtime, which the
    // fix installs from a release tag on a local origin (never a home copy).
    const base = mkdtemp("ab-m5-origin-");
    const origin = path.join(base, "origin.git");
    const work = path.join(base, "work");
    git(base, "init", "-q", "--bare", "-b", "main", origin);
    git(base, "clone", "-q", origin, work);
    const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version, scripts: { setup: "node -e 0", test: "node -e 0" } }));
    fs.mkdirSync(path.join(work, "server", "build"), { recursive: true });
    fs.mkdirSync(path.join(work, "cli"), { recursive: true });
    fs.writeFileSync(path.join(work, "server", "build", "index.js"), "// server");
    fs.writeFileSync(path.join(work, "server", "build", "front.js"), "// front");
    fs.writeFileSync(path.join(work, "cli", "agent-bridge.mjs"), "// cli");
    git(work, "add", "-A");
    git(work, "commit", "-qm", `release ${version}`);
    git(work, "tag", `v${version}`);
    git(work, "push", "-q", "--tags", "origin", "HEAD:main");
    const ws = trackedWorkspace();
    const r = runCli(ws, ["doctor", "--fix"], { AGENT_BRIDGE_ORIGIN: origin });
    // The file is regenerated: no ${HOME}, points at the workspace runtime.
    const text = fs.readFileSync(path.join(ws, ".mcp.json"), "utf8");
    assert.ok(!text.includes("${HOME}"), `no home path: ${text}`);
    assert.match(text, /\.agent-bridge\/runtime\//);
    // The file still exists on disk (never deleted).
    assert.ok(fs.existsSync(path.join(ws, ".mcp.json")));
    // It is git-ignored.
    const gi = fs.readFileSync(path.join(ws, ".gitignore"), "utf8");
    assert.ok(/^\.mcp\.json$/m.test(gi), `git-ignored: ${gi}`);
    // And removed from the index (git status shows it as untracked+ignored,
    // not as a staged deletion the bridge would commit).
    const ls = git(ws, "ls-files", "--cached", ".mcp.json").trim();
    assert.strictEqual(ls, "", "removed from the index");
    // The fix reports that the removal is the lead's to commit.
    assert.match(r.out, /review gate|lead.*commit/s);
  });
});
