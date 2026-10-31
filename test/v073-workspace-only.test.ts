// #102 + #103 (owner rulings, 2026-10-31): one bridge per workspace, nothing
// outside it. Built on the shared runtime-install code path:
// - #102: an EXISTING workspace with no runtime installs from the newest
//   release tag on the origin (doctor --fix / self-heal), never a copy of
//   ~/.agent-bridge; `runtime.pin` in policy.json holds it at a version.
// - #103: every host's MCP config carries an explicit --workspace using that
//   host's own workspace variable (claude-code included); doctor FAILs on a
//   live seat whose server runs from outside the workspace, and on bridge
//   update state outside the workspace; doctor WARNs while ~/.agent-bridge
//   still exists (retired; the owner removes it).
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

/**
 * A local bare origin holding the given release tags (newest last), standing
 * in for the repo's real origin. No-op setup/test scripts keep the updater's
 * staged build/test path offline.
 */
function releaseOrigin(...versions: string[]): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-origin-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  for (const version of versions) {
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
  }
  return origin;
}

/** A temp HOME holding a legacy v0.6.x install at ~/.agent-bridge. */
function legacyHome(version = "0.6.7"): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-home-"));
  const bridge = path.join(home, ".agent-bridge");
  fs.mkdirSync(path.join(bridge, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "cli"), { recursive: true });
  fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(bridge, "server", "build", "index.js"), `// server ${version}`);
  fs.writeFileSync(path.join(bridge, "cli", "agent-bridge.mjs"), `// cli ${version}`);
  return home;
}

/** A workspace set up the v0.6.x way: init marker, hosts recorded, configs pointing at HOME. */
function legacyWorkspace(home: string, extraPolicy: Record<string, unknown> = {}): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-ws-"));
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.7", hosts: ["claude-code", "zoo"], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "wso", initHosts: ["claude-code", "zoo"], ...extraPolicy }));
  fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [`${home}/.agent-bridge/server/build/index.js`] } } }));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [`${home}/.agent-bridge/server/build/index.js`], timeout: 3600, alwaysAllow: ["whoami"] } } }));
  return ws;
}

const runCli = (args: string[], env: Record<string, string>) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

describe("#102 + #103: one bridge per workspace, nothing outside it", () => {
  it("an existing workspace with no runtime installs the newest release tag; the HOME copy is never read", () => {
    const home = legacyHome("0.6.7");
    const origin = releaseOrigin("0.7.1", "0.7.2");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    // The self-heal repair (session-start runs doctor --fix without --hooks).
    const r = runCli(["--workspace", ws, "session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    // The runtime is the NEWEST release tag's version, with the release's own files.
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.7.2");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.7.2", "the newest release tag is installed");
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.7.2", "the runtime's content comes from the release, not the HOME copy");
    // No legacy home version was copied alongside.
    assert.deepStrictEqual(fs.readdirSync(path.join(ws, ".agent-bridge", "runtime")).filter((d) => d !== "staging").sort(), ["0.7.2"], "only the release version is in the runtime");
    // The HOME copy is untouched.
    assert.strictEqual(fs.readFileSync(path.join(home, ".agent-bridge", "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.6.7", "home copy files intact");
    // The configs were regenerated to point at the workspace runtime.
    const zooArg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    assert.match(zooArg, /\/\.agent-bridge\/runtime\/0\.7\.2\/server\/build\/(front|index)\.js$/, `config points at the workspace runtime: ${zooArg}`);
    assert.ok(!zooArg.includes(home), `no home path in the config: ${zooArg}`);
  }, 120000);

  it("runtime.pin holds the workspace at the pinned version, not the newest tag", () => {
    const home = legacyHome("0.6.7");
    const origin = releaseOrigin("0.7.1", "0.7.2");
    const ws = legacyWorkspace(home, { runtime: { pin: "0.7.1" } });
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    const r = runCli(["--workspace", ws, "session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.7.1");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.7.1", "the PINNED release is installed");
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "runtime", "0.7.2")), "the newest tag was not installed");
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.7.1", "the runtime's content comes from the pinned release");
  }, 120000);

  it("a workspace that already has a runtime keeps it (no re-install, no HOME read)", () => {
    const home = legacyHome("0.6.7");
    const ws = legacyWorkspace(home);
    // A runtime the workspace already runs (as an earlier install left it).
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.7.0");
    fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
    fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
    fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.7.0" }));
    fs.writeFileSync(path.join(runtime, "server", "build", "front.js"), "// front 0.7.0");
    fs.writeFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "// cli 0.7.0");
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    delete env.AGENT_BRIDGE_ORIGIN;
    const r = runCli(["--workspace", ws, "session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.7.0", "the existing runtime was not replaced");
    assert.deepStrictEqual(fs.readdirSync(path.join(ws, ".agent-bridge", "runtime")).sort(), ["0.7.0"], "nothing else was installed");
  }, 60000);

  it("init writes an explicit --workspace for every host, claude-code included", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-init-home-"));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-init-ws-"));
    // Seed a runtime so init is not fresh and writes configs against it.
    const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    const runtime = path.join(ws, ".agent-bridge", "runtime", version);
    fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
    fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
    fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
    fs.writeFileSync(path.join(runtime, "server", "build", "front.js"), "");
    fs.writeFileSync(path.join(runtime, "server", "build", "index.js"), "");
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    delete env.AGENT_BRIDGE_ORIGIN;
    const r = runCli(["init", ws, "--hosts", "claude-code,zoo"], env);
    assert.strictEqual(r.code, 0, r.out);
    // claude-code: --workspace with its own variable (CLAUDE_PROJECT_DIR).
    const claude = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).mcpServers["agent-bridge"].args;
    assert.ok(claude.includes("--workspace"), `claude-code entry carries --workspace, got ${JSON.stringify(claude)}`);
    const wsIdx = claude.indexOf("--workspace");
    assert.strictEqual(claude[wsIdx + 1], "${CLAUDE_PROJECT_DIR:-.}", `claude-code uses its own workspace variable, got ${JSON.stringify(claude)}`);
    // zoo: --workspace with ${workspaceFolder}.
    const zoo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args;
    const zIdx = zoo.indexOf("--workspace");
    assert.ok(zIdx > -1, `zoo entry carries --workspace, got ${JSON.stringify(zoo)}`);
    assert.strictEqual(zoo[zIdx + 1], "${workspaceFolder}", `zoo uses its own workspace variable, got ${JSON.stringify(zoo)}`);
  }, 60000);

  it("doctor FAILs on a live seat whose server runs from outside the workspace (#93/#103)", async () => {
    const doctor = await import("../server/src/doctor.js");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-seat-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge", "agents"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.2", hosts: [], at: new Date().toISOString(), via: "init" }));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-out-"));
    // A live seat (this test's own pid) whose recorded server script sits outside the workspace.
    fs.writeFileSync(
      path.join(ws, ".agent-bridge", "agents", "worker.json"),
      JSON.stringify({ name: "worker", lastSeen: new Date().toISOString(), pid: process.pid, serverScript: path.join(outside, "server", "build", "front.js") }),
    );
    const bad = doctor.checkSeatServers(ws);
    assert.strictEqual(bad.status, "FAIL", JSON.stringify(bad));
    assert.match(bad.detail, /outside the workspace/, `the detail names the breach: ${bad.detail}`);
    // The same seat recorded INSIDE the workspace is fine.
    fs.writeFileSync(
      path.join(ws, ".agent-bridge", "agents", "worker.json"),
      JSON.stringify({ name: "worker", lastSeen: new Date().toISOString(), pid: process.pid, serverScript: path.join(ws, ".agent-bridge", "runtime", "0.7.2", "server", "build", "front.js") }),
    );
    const good = doctor.checkSeatServers(ws);
    assert.strictEqual(good.status, "OK", JSON.stringify(good));
  });

  it("doctor FAILs on bridge update state or staging outside the workspace (#99/#103)", async () => {
    const doctor = await import("../server/src/doctor.js");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-state-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-state-home-"));
    const bridge = path.join(home, ".agent-bridge");
    // A legacy home layout with update scaffolding beside the live clone.
    fs.mkdirSync(bridge, { recursive: true });
    fs.writeFileSync(path.join(home, ".agent-bridge-update-state.json"), "{}");
    const bad = doctor.checkBridgeStatePaths(ws, bridge);
    assert.strictEqual(bad.status, "FAIL", JSON.stringify(bad));
    assert.match(bad.detail, /outside the workspace/, `the detail names the breach: ${bad.detail}`);
    // The same scaffolding inside the workspace's runtime root is fine.
    const runtime = path.join(ws, ".agent-bridge", "runtime");
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, "update-state.json"), "{}");
    const good = doctor.checkBridgeStatePaths(ws, path.join(runtime, "0.7.2"));
    assert.strictEqual(good.status, "OK", JSON.stringify(good));
  });

  it("doctor WARNs while ~/.agent-bridge still exists (retired; the owner removes it)", async () => {
    const doctor = await import("../server/src/doctor.js");
    const home = legacyHome("0.6.7");
    const r = doctor.checkLegacyHome({ HOME: home });
    assert.strictEqual(r.status, "WARN", JSON.stringify(r));
    assert.match(r.fix, /remove/i, `the fix tells the owner what to do: ${r.fix}`);
    const clean = doctor.checkLegacyHome({ HOME: fs.mkdtempSync(path.join(os.tmpdir(), "ab-wso-clean-")) });
    assert.strictEqual(clean.status, "OK", JSON.stringify(clean));
  });
});
