// v0.6.8 Part 3: a workspace with a vendored bridge copy committed in its
// tree (<ws>/agent-bridge/ with its MCP configs pointing at it):
// - doctor WARNs on it;
// - doctor --fix installs the release runtime and regenerates the host
//   configs to point at the runtime;
// - the vendored folder is left in place, and the fix reports that the
//   workspace's lead can remove it through its own review gate.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

/** A workspace with a vendored bridge copy and configs pointing at it. */
function vendoredWorkspace(): { ws: string; vendored: string } {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-vend-"));
  const vendored = path.join(ws, "agent-bridge");
  fs.mkdirSync(path.join(vendored, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(vendored, "cli"), { recursive: true });
  fs.writeFileSync(path.join(vendored, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.5.0" }));
  fs.writeFileSync(path.join(vendored, "server", "build", "index.js"), "// old server");
  fs.writeFileSync(path.join(vendored, "cli", "agent-bridge.mjs"), "// old cli");
  // The workspace's configs point at the vendored copy (the committed shape).
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.5.0", hosts: ["claude-code", "zoo"], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ initHosts: ["claude-code", "zoo"] }));
  fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${CLAUDE_PROJECT_DIR:-.}/agent-bridge/server/build/index.js"] } } }));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${workspaceFolder}/agent-bridge/server/build/index.js"], timeout: 3600, alwaysAllow: ["whoami"] } } }));
  return { ws, vendored };
}

const runCli = (ws: string, args: string[], env: Record<string, string> = {}) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_HOME: root, ...env } }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

/** A temp HOME whose extension dirs hold this tree's version as the VSIX. */
const ownHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-vend-home-"));
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  for (const dir of ["~/.vscode/extensions", "~/.vscode-insiders/extensions"]) {
    const ext = dir.replace(/^~/, home);
    const vsixDir = path.join(ext, `martinsharkey.agent-bridge-${version}`);
    fs.mkdirSync(vsixDir, { recursive: true });
    fs.writeFileSync(path.join(vsixDir, "package.json"), JSON.stringify({ name: "agent-bridge", publisher: "martinsharkey", version }));
  }
  return home;
};

describe("v0.6.8 Part 3: replacing a vendored bridge copy", () => {
  it("doctor --fix migrates a home install into the runtime without its .git (#100)", () => {
    // On Windows, cpSync hands its filter long-path names (\\?\C:\...). Before the
    // fix rel came out as the whole path, so the .git and .agent-bridge/ exclusions
    // never matched (and a source folder named "staging", where installRuntime
    // stages, was filtered out entirely). The source here is the legacy shared
    // home install, the first copy candidate once AGENT_BRIDGE_HOME is unset.
    const { ws } = vendoredWorkspace();
    const home = ownHome();
    const src = path.join(home, ".agent-bridge");
    fs.mkdirSync(path.join(src, "server", "build"), { recursive: true });
    fs.mkdirSync(path.join(src, "cli"), { recursive: true });
    fs.mkdirSync(path.join(src, ".git"), { recursive: true });
    fs.writeFileSync(path.join(src, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.0.99" }));
    fs.writeFileSync(path.join(src, "server", "build", "index.js"), "// home server");
    fs.writeFileSync(path.join(src, "cli", "agent-bridge.mjs"), "// home cli");
    fs.writeFileSync(path.join(src, ".git", "HEAD"), "ref: refs/heads/main\n");
    runCli(ws, ["doctor", "--fix"], { HOME: home, USERPROFILE: home, AGENT_BRIDGE_HOME: "" });
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.0.99");
    assert.ok(fs.existsSync(path.join(runtime, "server", "build", "index.js")), "the home install is copied into the runtime");
    assert.ok(!fs.existsSync(path.join(runtime, ".git")), "the home install's .git is not copied");
  });

  it("doctor WARNs on a vendored copy", () => {
    const { ws } = vendoredWorkspace();
    const r = runCli(ws, ["doctor", "--json"]);
    const report = JSON.parse(r.out);
    const vendored = (report.checks ?? []).find((c: any) => c.name === "vendored-copy");
    assert.ok(vendored, `a vendored-copy check exists: ${JSON.stringify((report.checks ?? []).map((c: any) => c.name))}`);
    assert.strictEqual(vendored.status, "WARN", JSON.stringify(vendored));
    assert.match(vendored.detail, /vendored/);
    assert.match(vendored.fix, /doctor --fix/);
  });

  it("doctor --fix installs the runtime, regenerates the configs, leaves the vendored folder and reports the review gate", () => {
    const { ws, vendored } = vendoredWorkspace();
    const home = ownHome();
    const env = { HOME: home, USERPROFILE: home };
    delete (env as any).VSCODE_EXTENSIONS_DIR;
    const r = runCli(ws, ["doctor", "--fix"], env);
    void vendored;
    assert.strictEqual(r.code, 0, r.out);
    // The runtime is installed (from this running install, its version).
    const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    const runtime = path.join(ws, ".agent-bridge", "runtime", version);
    assert.ok(fs.existsSync(path.join(runtime, "server", "build", "index.js")), "runtime installed");
    // The configs point at the runtime, not the vendored folder. v0.7.0 Task 12:
    // the entry is front.js when the runtime ships one (this tree's build does),
    // else index.js — the writer never names a file the runtime lacks.
    const entry = fs.existsSync(path.join(runtime, "server", "build", "front.js")) ? "front" : "index";
    const claude = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    const zoo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    assert.match(claude, new RegExp(`\\.agent-bridge/runtime/${version}/server/build/${entry}\\.js$`));
    assert.match(zoo, new RegExp(`^\\$\\{workspaceFolder\\}/\\.agent-bridge/runtime/${version}/server/build/${entry}\\.js$`));
    for (const p of [claude, zoo]) assert.ok(!p.includes("/agent-bridge/server"), `no vendored path left: ${p}`);
    // The vendored folder is left in place.
    assert.ok(fs.existsSync(path.join(vendored, "package.json")), "vendored folder left in place");
    // The fix says the lead can remove it through the workspace's review gate.
    assert.match(r.out, /vendored.*review gate|review gate.*vendored/s);
    // doctor's vendored-copy WARN is gone after the configs no longer point there.
    const d = runCli(ws, ["doctor", "--json"], env);
    const report = JSON.parse(d.out);
    const mcp = (report.checks ?? []).find((c: any) => c.name === "mcp-configs");
    assert.strictEqual(mcp.status, "OK", JSON.stringify(mcp));
    const vendoredCheck = (report.checks ?? []).find((c: any) => c.name === "vendored-copy");
    assert.ok(!vendoredCheck || vendoredCheck.status !== "FAIL", JSON.stringify(vendoredCheck));
  });
});
