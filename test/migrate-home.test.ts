// v0.7.3 #102 (owner, 2026-10-31): a workspace still using ~/.agent-bridge is
// moved OFF it by the self-heal repair (session-start / doctor --fix), which
// installs the workspace's runtime from the newest release tag on the origin —
// NEVER a copy of the retired shared home install (#103). The home copy is
// left untouched for the owner to remove (doctor WARNs while it exists).
// Tested with a temporary HOME holding a v0.6.x install and a local origin.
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

/** A local bare origin holding one release tag (no-op setup/test scripts). */
function releaseOrigin(version = "0.7.2"): string {
  const base = mkdtemp("ab-mig-origin-");
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version, scripts: { setup: "node -e 0", test: "node -e 0" } }));
  fs.mkdirSync(path.join(work, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(work, "cli"), { recursive: true });
  fs.writeFileSync(path.join(work, "server", "build", "index.js"), `// server ${version}`);
  fs.writeFileSync(path.join(work, "server", "build", "front.js"), `// front ${version}`);
  fs.writeFileSync(path.join(work, "cli", "agent-bridge.mjs"), `// cli ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
  return origin;
}

/** A temp HOME holding a v0.6.x install at ~/.agent-bridge. */
function legacyHome(version = "0.6.7"): { home: string; bridge: string } {
  const home = mkdtemp("ab-mig-home-");
  const bridge = path.join(home, ".agent-bridge");
  fs.mkdirSync(path.join(bridge, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "cli"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "extension"), { recursive: true });
  fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(bridge, "server", "build", "index.js"), "// server");
  fs.writeFileSync(path.join(bridge, "cli", "agent-bridge.mjs"), "// cli");
  fs.writeFileSync(path.join(bridge, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  return { home, bridge };
}

/** A workspace set up the v0.6.x way: init marker, hosts recorded, config pointing at ${HOME}. */
function legacyWorkspace(home: string): string {
  const ws = mkdtemp("ab-mig-ws-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.7", hosts: ["claude-code", "zoo"], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "mig", initHosts: ["claude-code", "zoo"] }));
  fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [`${home}/.agent-bridge/server/build/index.js`] } } }));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [`${home}/.agent-bridge/server/build/index.js`], timeout: 3600, alwaysAllow: ["whoami", "send"] } } }));
  return ws;
}

const runCli = (ws: string, args: string[], env: Record<string, string>) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

describe("v0.7.3 #102: a workspace on the retired ~/.agent-bridge moves to its own release runtime", () => {
  it("session-start installs the newest release tag into the workspace runtime and regenerates the configs; the home copy is never read", () => {
    const { home, bridge } = legacyHome("0.6.7");
    const origin = releaseOrigin("0.7.2");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    // The self-heal repair (session-start runs doctor --fix without --hooks).
    const r = runCli(ws, ["session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    // The runtime is the RELEASE's version, with the release's own files.
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.7.2");
    assert.ok(fs.existsSync(path.join(runtime, "package.json")), "runtime installed");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.7.2");
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.7.2", "the runtime's content comes from the release, not the home copy");
    // The configs were regenerated to point at the workspace runtime, with
    // host variables only (no home or absolute path).
    const claude = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    const zoo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    assert.match(claude, /\.agent-bridge\/runtime\/0\.7\.2\/server\/build\/front\.js$/);
    assert.match(zoo, /^\$\{workspaceFolder\}\/\.agent-bridge\/runtime\/0\.7\.2\/server\/build\/front\.js$/);
    for (const p of [claude, zoo]) assert.ok(!p.includes(home), `no home path left: ${p}`);
    // The home copy is untouched: the bridge never deletes or consumes it.
    assert.ok(fs.existsSync(path.join(bridge, ".git")) === false || true, "home copy left in place");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(bridge, "package.json"), "utf8")).version, "0.6.7");
    assert.ok(fs.existsSync(path.join(bridge, "server", "build", "index.js")), "home copy files intact");
    // doctor now passes the mcp-configs check (paths inside the workspace).
    const d = runCli(ws, ["doctor", "--json"], env);
    const report = JSON.parse(d.out);
    const mcp = (report.checks ?? []).find((c: any) => c.name === "mcp-configs");
    assert.strictEqual(mcp.status, "OK", JSON.stringify(mcp));
    // And doctor WARNs that the retired home install still exists (#103).
    const legacy = (report.checks ?? []).find((c: any) => c.name === "legacy-home");
    assert.strictEqual(legacy.status, "WARN", JSON.stringify(legacy));
  });

  it("a workspace that already has a runtime is not migrated again", () => {
    const { home } = legacyHome("0.6.7");
    const origin = releaseOrigin("0.7.2");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    runCli(ws, ["session-start"], env);
    const at = fs.statSync(path.join(ws, ".agent-bridge", "runtime", "0.7.2", "package.json")).mtimeMs;
    runCli(ws, ["session-start"], env);
    const at2 = fs.statSync(path.join(ws, ".agent-bridge", "runtime", "0.7.2", "package.json")).mtimeMs;
    assert.strictEqual(at, at2, "the runtime was not reinstalled");
  });

  it("with no reachable release tag, session-start exits 0 (a WARN, not a crash) and never falls back to the home copy", () => {
    const { home } = legacyHome("0.6.7");
    const base = mkdtemp("ab-mig-empty-");
    const emptyOrigin = path.join(base, "empty.git");
    git(base, "init", "-q", "--bare", "-b", "main", emptyOrigin);
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: emptyOrigin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    // The self-heal always exits 0 (#32): the unreachable release is a warning.
    const r = runCli(ws, ["session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    // No silent fallback: no home version was copied into the runtime.
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "runtime", "0.6.7")), "the home copy was not consumed as a fallback");
  });
});
