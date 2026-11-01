// v0.7.0 (brief v070-runtime-from-release): a fresh workspace's runtime comes
// from a release tag, not a copy of the home install. Part 1 of the brief:
// - fresh workspace (no runtime, no init marker, no host config naming the
//   bridge): `init` installs the newest release tag from the repo's origin
//   (AGENT_BRIDGE_ORIGIN points the CLI at a local bare origin fixture),
//   through the updater's own staging/verify/test path;
// - a workspace already using the HOME install keeps the M1 migration;
// - no reachable tag: `init` exits non-zero with a message naming the missing
//   release; never a silent fallback to a home copy.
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
 * A local bare origin holding one release tag, standing in for the repo's
 * real origin. The release's package.json carries no-op setup/test scripts so
 * the updater's staged build/test path (npm run setup, npm test) runs offline.
 */
function releaseOrigin(version = "0.6.8"): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-origin-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version, scripts: { setup: "node -e 0", test: "node -e 0" } }));
  fs.mkdirSync(path.join(work, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(work, "cli"), { recursive: true });
  fs.writeFileSync(path.join(work, "server", "build", "index.js"), `// server ${version}`);
  fs.writeFileSync(path.join(work, "cli", "agent-bridge.mjs"), `// cli ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
  return origin;
}

/** A temp HOME holding a legacy v0.6.x install at ~/.agent-bridge. */
function legacyHome(version = "0.6.7"): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-home-"));
  const bridge = path.join(home, ".agent-bridge");
  fs.mkdirSync(path.join(bridge, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(bridge, "cli"), { recursive: true });
  fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.writeFileSync(path.join(bridge, "server", "build", "index.js"), `// server ${version}`);
  fs.writeFileSync(path.join(bridge, "cli", "agent-bridge.mjs"), `// cli ${version}`);
  return home;
}

/** A workspace set up the v0.6.x way: init marker, hosts recorded, configs pointing at HOME. */
function legacyWorkspace(home: string): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-mig-"));
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.7", hosts: ["claude-code", "zoo"], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "mig", initHosts: ["claude-code", "zoo"] }));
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

describe("v0.7.0 (brief v070-runtime-from-release): a fresh workspace's runtime comes from a release tag", () => {
  it("with a legacy HOME install, a fresh workspace's init installs the release tag from the origin, not the HOME copy", () => {
    const home = legacyHome("0.6.7");
    const origin = releaseOrigin("0.6.8");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-ws-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    const r = runCli(["init", ws, "--hosts", "zoo"], env);
    assert.strictEqual(r.code, 0, r.out);
    // The runtime is the release tag's version, with the release's own files.
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.6.8");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.6.8", "the release tag's version is installed");
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.6.8", "the runtime's content comes from the release, not the HOME copy");
    // No legacy home version was copied alongside.
    assert.deepStrictEqual(fs.readdirSync(path.join(ws, ".agent-bridge", "runtime")).sort(), ["0.6.8"], "only the release version is in the runtime");
    // The HOME copy is untouched.
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, ".agent-bridge", "package.json"), "utf8")).version, "0.6.7", "home copy untouched");
    assert.strictEqual(fs.readFileSync(path.join(home, ".agent-bridge", "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.6.7", "home copy files intact");
    // The configs point at the workspace runtime for the installed release.
    const zooArg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"].args[0];
    assert.match(zooArg, /\/\.agent-bridge\/runtime\/0\.6\.8\/server\/build\/index\.js$/, zooArg);
    assert.ok(!zooArg.includes(home), `no home path in the config: ${zooArg}`);
  }, 120000);

  it("a workspace already using the HOME install installs the newest release tag, never the HOME copy (#102)", () => {
    const home = legacyHome("0.6.7");
    const origin = releaseOrigin("0.6.8");
    const ws = legacyWorkspace(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    // The self-heal repair (session-start runs doctor --fix). #102 replaced the
    // M1 home-copy: an existing workspace with no runtime installs the newest
    // release tag, so it is never coupled to the retired shared home install.
    const r = runCli(["--workspace", ws, "session-start"], env);
    assert.strictEqual(r.code, 0, r.out);
    const runtime = path.join(ws, ".agent-bridge", "runtime", "0.6.8");
    assert.ok(fs.existsSync(path.join(runtime, "package.json")), "runtime installed");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8")).version, "0.6.8", "the newest release tag, not the HOME copy's 0.6.7");
    assert.strictEqual(fs.readFileSync(path.join(runtime, "cli", "agent-bridge.mjs"), "utf8"), "// cli 0.6.8", "the runtime's content comes from the release");
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "runtime", "0.6.7")), "the HOME copy's version was never copied");
  }, 120000);

  it("with no reachable release tag, init exits non-zero with a message naming the missing release", () => {
    const home = legacyHome("0.6.7");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-empty-"));
    const emptyOrigin = path.join(base, "empty.git");
    git(base, "init", "-q", "--bare", "-b", "main", emptyOrigin);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-rfr-ws2-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: emptyOrigin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    const r = runCli(["init", ws, "--hosts", "zoo"], env);
    assert.notStrictEqual(r.code, 0, "init must fail when no release tag is reachable");
    assert.match(r.out, /no release tag/i, `the message names the missing release: ${r.out}`);
    assert.match(r.out, /empty\.git/, `the message names the origin it could not reach: ${r.out}`);
    // No silent fallback: nothing was installed and no configs were written.
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "runtime")), "no runtime was installed");
    assert.ok(!fs.existsSync(path.join(ws, ".roo", "mcp.json")), "no host config was written");
    assert.ok(fs.existsSync(path.join(home, ".agent-bridge", "package.json")), "the home copy was not consumed as a fallback");
  });
});
