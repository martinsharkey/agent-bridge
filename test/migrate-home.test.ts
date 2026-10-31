// v0.6.8 Part 2 (M1, layout spec §5): a workspace still using ~/.agent-bridge
// is moved to its own runtime by the self-heal repair (session-start /
// doctor --fix). The home copy is left untouched until no workspace uses it.
// Tested with a temporary HOME holding a v0.6.x install.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

/** A temp HOME holding a v0.6.x install at ~/.agent-bridge (a git clone). */
function legacyHome(version = "0.6.7"): { home: string; bridge: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mig-home-"));
  const bridge = path.join(home, ".agent-bridge");
  fs.mkdirSync(path.join(bridge, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "cli"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "extension"), { recursive: true });
  fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(bridge, "server", "build", "index.js"), "// server");
  fs.writeFileSync(path.join(bridge, "cli", "agent-bridge.mjs"), "// cli");
  fs.writeFileSync(path.join(bridge, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(bridge, "init", "-q", "-b", "main");
  git(bridge, "add", "-A");
  git(bridge, "commit", "-qm", `install ${version}`);
  return { home, bridge };
}

/** A workspace set up the v0.6.x way: init marker, hosts recorded, config pointing at ${HOME}. */
function legacyWorkspace(home: string): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mig-ws-"));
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

describe("v0.6.8 Part 2 (M1): a shared ~/.agent-bridge migrates to the workspace runtime", () => {
  it("session-start migrates the legacy home install into the workspace runtime and regenerates the configs; the home copy is untouched", () => {
    const { home, bridge } = legacyHome("0.6.7");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    // The self-heal repair (session-start runs doctor --fix without --hooks).
    const r = runCli(ws, ["session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    // The runtime now exists in the workspace, at the legacy version.
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.6.7");
    assert.ok(fs.existsSync(path.join(runtime, "package.json")), "runtime installed");
    assert.ok(fs.existsSync(path.join(runtime, "server", "build", "index.js")), "server in the runtime");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.6.7");
    // The configs were regenerated to point at the workspace runtime, with
    // host variables only (no home or absolute path).
    const claude = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    const zoo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    assert.match(claude, /\.agent-bridge\/runtime\/0\.6\.7\/server\/build\/index\.js$/);
    assert.match(zoo, /^\$\{workspaceFolder\}\/\.agent-bridge\/runtime\/0\.6\.7\/server\/build\/index\.js$/);
    for (const p of [claude, zoo]) assert.ok(!p.includes(home), `no home path left: ${p}`);
    // The home copy is untouched: still a git clone at the same version.
    assert.ok(fs.existsSync(path.join(bridge, ".git")), "home copy left in place");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(bridge, "package.json"), "utf8")).version, "0.6.7");
    assert.ok(fs.existsSync(path.join(bridge, "server", "build", "index.js")), "home copy files intact");
    // doctor now passes the mcp-configs check (paths inside the workspace).
    const d = runCli(ws, ["doctor", "--json"], env);
    const report = JSON.parse(d.out);
    const mcp = (report.checks ?? []).find((c: any) => c.name === "mcp-configs");
    assert.strictEqual(mcp.status, "OK", JSON.stringify(mcp));
  });

  it("a workspace that already has a runtime is not migrated again", () => {
    const { home } = legacyHome("0.6.7");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    runCli(ws, ["session-start"], env);
    const at = fs.statSync(path.join(ws, ".agent-bridge", "runtime", "0.6.7", "package.json")).mtimeMs;
    runCli(ws, ["session-start"], env);
    const at2 = fs.statSync(path.join(ws, ".agent-bridge", "runtime", "0.6.7", "package.json")).mtimeMs;
    assert.strictEqual(at, at2, "the runtime was not reinstalled");
  });
});
