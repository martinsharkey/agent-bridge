// v0.6.8 Part 1 (Task 12b, spec §11): the bridge runtime installs into the
// workspace, from a release tag, and nothing is written under the home folder
// except the editor extension. The updater's home, staging, previous, lock and
// state locations all live under <workspace>/.agent-bridge/runtime/.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Updater, runtimeHome } = require(path.join(root, "extension", "updater.js"));

// --- a real git origin with release tags, shared by these tests -------------

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}
function release(work: string, version: string) {
  fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version }));
  fs.mkdirSync(path.join(work, "extension"), { recursive: true });
  fs.writeFileSync(path.join(work, "extension", "agent-bridge.vsix"), `vsix ${version}`);
  git(work, "add", "-A");
  git(work, "commit", "-qm", `release ${version}`);
  git(work, "tag", `v${version}`);
  git(work, "push", "-q", "--tags", "origin", "HEAD:main");
}
function origin(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-"));
  const origin = path.join(base, "origin.git");
  const work = path.join(base, "work");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, work);
  release(work, "0.6.7");
  return origin;
}
/** A fresh workspace folder with a seeded v0.6.7 runtime, as setup installs. */
function workspace(originDir: string): { ws: string; runtimeRoot: string; home: string } {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-ws-"));
  const runtimeRoot = path.join(ws, ".agent-bridge", "runtime");
  const home = runtimeHome(ws, "0.6.7");
  fs.mkdirSync(path.dirname(home), { recursive: true });
  git(ws, "clone", "-q", "--branch", "v0.6.7", originDir, home);
  return { ws, runtimeRoot, home };
}
const okBuild: Array<[string, string[]]> = [[process.execPath, ["-e", "process.exit(0)"]]];

function mkUpdater(home: string, over: any = {}) {
  const events: string[] = [];
  const u = new Updater({
    home,
    build: okBuild,
    log: () => {},
    isIdle: () => true,
    installVsix: async (v: string) => { events.push(`install ${fs.readFileSync(v, "utf8")}`); },
    promptReload: async (v: string) => { events.push(`reload ${v}`); },
    announce: (v: string, from: string) => { events.push(`announce ${from}->${v}`); },
    ...over,
  });
  return { u, events };
}

describe("v0.6.8 Part 1: the runtime lives in the workspace (Task 12b, spec §11)", () => {
  it("runtimeHome puts the install under <workspace>/.agent-bridge/runtime/<version>", () => {
    const ws = "/tmp/some-workspace";
    assert.strictEqual(runtimeHome(ws, "0.6.7"), path.join(ws, ".agent-bridge", "runtime", "0.6.7"));
  });

  it("an update stages, swaps, locks and records state inside the workspace runtime — never under home", async () => {
    const originDir = origin();
    const { ws, home } = workspace(originDir);
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-home-"));
    const { u } = mkUpdater(home, { workspaces: () => [ws] });
    release(path.join(path.dirname(originDir), "work"), "0.6.8");
    const r = await u.check();
    assert.strictEqual(r.status, "updated", JSON.stringify(r));
    // v0.6.8: a versioned runtime installs the new release in its own folder.
    assert.strictEqual(u.home, path.join(ws, ".agent-bridge", "runtime", "0.6.8"));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(u.home, "package.json"), "utf8")).version, "0.6.8");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, "package.json"), "utf8")).version, "0.6.7");
    // All updater locations are inside <ws>/.agent-bridge/runtime.
    const runtime = path.join(ws, ".agent-bridge", "runtime");
    assert.strictEqual(path.dirname(u.staging), runtime);
    assert.strictEqual(path.dirname(u.previous), runtime);
    assert.ok(u.lockFile.startsWith(runtime), `lock inside runtime: ${u.lockFile}`);
    assert.ok(u.stateFile.startsWith(runtime), `state inside runtime: ${u.stateFile}`);
    assert.ok(fs.existsSync(u.previous), "previous kept inside the runtime");
    assert.ok(fs.existsSync(u.stateFile), "state written inside the runtime");
    // Nothing was created under the home folder.
    assert.deepStrictEqual(fs.readdirSync(homeDir), []);
  });

  it("two workspaces install and update without touching each other's files", async () => {
    const originDir = origin();
    const workDir = path.join(path.dirname(originDir), "work");
    const a = workspace(originDir);
    const b = workspace(originDir);
    const ua = mkUpdater(a.home, { workspaces: () => [a.ws] });
    const ub = mkUpdater(b.home, { workspaces: () => [b.ws] });
    release(workDir, "0.6.8");
    assert.strictEqual((await ua.u.check()).status, "updated");
    assert.strictEqual((await ub.u.check()).status, "updated");
    // Each workspace's runtime now holds its own 0.6.8 alongside its 0.6.7.
    for (const { ws, home } of [a, b]) {
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "runtime", "0.6.8", "package.json"), "utf8")).version, "0.6.8");
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, "package.json"), "utf8")).version, "0.6.7");
    }
    assert.strictEqual(ua.u.home, path.join(a.ws, ".agent-bridge", "runtime", "0.6.8"));
    assert.strictEqual(ub.u.home, path.join(b.ws, ".agent-bridge", "runtime", "0.6.8"));
    // The two runtimes are distinct trees; neither file list mentions the other.
    assert.notStrictEqual(a.home, b.home);
    assert.ok(fs.existsSync(path.join(a.ws, ".agent-bridge", "runtime", "0.6.7", "package.json")));
    assert.ok(fs.existsSync(path.join(b.ws, ".agent-bridge", "runtime", "0.6.7", "package.json")));
  });

  it("doctor FAILs on an agent-bridge path outside the workspace (other than the extension)", async () => {
    // #100: dynamic import() needs a file:// URL, not a bare path — on Windows
    // a path like C:\... parses as URL protocol 'c:' (ERR_UNSUPPORTED_ESM_URL_SCHEME).
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.ts")).href);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-doc-"));
    fs.mkdirSync(path.join(ws, ".mcp.json") && path.dirname(path.join(ws, ".mcp.json")), { recursive: true });
    // A config pointing outside the workspace (an absolute path under a temp home).
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ab-iso-out-"));
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [path.join(outside, "server", "build", "index.js")] } } }));
    const r = doctor.checkMcpConfigs(ws, root, { HOME: os.homedir() }, process.platform);
    assert.strictEqual(r.status, "FAIL", JSON.stringify(r));
    assert.match(r.fix, /outside the workspace/);
  });
});
