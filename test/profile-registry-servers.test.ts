// v0.7.10: a workspace profile's registry servers (the source-library is the
// shipped one) are written into the host MCP configs (.mcp.json, .roo/mcp.json)
// by init and by the doctor --fix self-heal, the spawned server answers MCP
// tools/list, a malformed manifest is reported naming the id, and doctor WARNs
// on a missing registration.
//
// Why each test fails on v0.7.9 (one line per test, repeated in the `it`
// headers below):
// - init writes no entry: registry/source-library/manifest.json shipped
//   `"startArgs": "--workspace ${workspace}"` (a string), and the CLI's
//   registry loop called `.map` on it, which threw; the bare `catch {}`
//   swallowed the error, so no host config ever gained the entry.
// - the self-heal test: the fix path never wrote registry entries at all, and
//   the underlying writer threw on the string startArgs anyway.
// - the spawn test: no entry was ever written, and the manifest's `source`
//   was server/src/source-library/index.ts (TypeScript source, not the
//   build), so even a hand-written entry pointed at a file that cannot run.
// - the malformed-manifest test: the bare `catch {}` swallowed every error
//   but a missing manifest, so a malformed field was silently dropped.
// - the doctor WARN test: doctor had no check for profile registry servers,
//   so a missing registration was invisible to it.
// - the string-entry test: eb22855 skips string entries, so a plain
//   "source-library" profile entry was never written.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtemp } from "./helpers/temp-dir.js";
import { seedRuntime } from "./helpers/seed-runtime.js";
import { runDoctor } from "../server/src/doctor.js";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

/** Run the real CLI entry point (init or doctor) against a fixture workspace.
 * `init` takes the workspace as a bare argument; `doctor` reads its workspace
 * only from --workspace (otherwise it falls back to the git toplevel, which is
 * the repo worktree, not the fixture). spawnSync so stderr is captured too:
 * execFileSync on success returns stdout only, and the writer's malformed-
 * manifest report goes to console.error. */
function runCli(sub: string, ws: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string } {
  const argv = sub === "doctor"
    ? [cli, "--workspace", ws, "doctor", ...args]
    : [cli, sub, ws, ...args];
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** A fixture workspace with a generic corpus and the source-library opt-in.
 * Scratch folders come from the tracked mkdtemp helper (#113): the runner's
 * TMPDIR inside the workspace, swept by the helper's own after() hook. */
function fixtureWs(prefix: string): string {
  const ws = mkdtemp(prefix);
  const dir = path.join(ws, "corpus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), "# Heading\n\nfixture body text\n");
  fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [{ id: "src-1", title: "Fixture Source", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] }));
  fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
  return ws;
}

/** The source-library entry in a host config, after init or --fix. */
function entryOf(file: string): { command: string; args: string[] } | undefined {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  return (cfg.mcpServers ?? cfg.servers ?? {})["source-library"] as { command: string; args: string[] } | undefined;
}

/** Assert the entry a host config must hold: the build path and --workspace.
 * `ctx` (the CLI run's own output) is included in each failure message so a
 * gate failure shows what init or doctor printed. */
function assertEntry(file: string, version: string, ctx = ""): void {
  const entry = entryOf(file);
  assert.ok(entry, `source-library entry in ${file}\n${ctx}`);
  assert.strictEqual(entry.command, "node", `${file}: node runtime\n${ctx}`);
  assert.strictEqual(entry.args[0].endsWith(`/.agent-bridge/runtime/${version}/server/build/source-library/index.js`), true, `${file}: the build path, got ${entry.args[0]}\n${ctx}`);
  assert.ok(entry.args.includes("--workspace"), `${file}: --workspace arg\n${ctx}`);
}

describe("v0.7.10: profile registry servers in host MCP configs", () => {
  it("init writes the source-library entry into .mcp.json and .roo/mcp.json, with the build path and --workspace", () => {
    // Fails on v0.7.9: the manifest's string startArgs made the CLI's
    // registry loop throw inside a bare catch {}, so no entry was written.
    const ws = fixtureWs("reg-init");
    const version = seedRuntime(ws);
    const r = runCli("init", ws, ["--hosts", "claude-code,zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    for (const file of [path.join(ws, ".mcp.json"), path.join(ws, ".roo", "mcp.json")]) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(!/\/Users\/|C:\\|~\/|\$\{HOME\}/.test(text), `no home or absolute path in ${file}: ${text}`);
      assertEntry(file, version);
      const entry = entryOf(file)!;
      assert.ok(entry.args.some((a: string) => /^\$\{workspaceFolder\}$|^\$\{CLAUDE_PROJECT_DIR/.test(a)), `${file}: the host's own workspace variable, got ${JSON.stringify(entry.args)}`);
    }
  });

  it("doctor --fix self-heals a missing source-library entry into .mcp.json and .roo/mcp.json", () => {
    // Fails on v0.7.9: the self-heal never wrote registry entries, and the
    // writer threw on the string startArgs anyway.
    const ws = fixtureWs("reg-fix");
    const version = seedRuntime(ws);
    const r0 = runCli("init", ws, ["--hosts", "claude-code,zoo"]);
    assert.strictEqual(r0.code, 0, r0.out);
    // Simulate the v0.7.9 outcome: the registry entry missing from both
    // configs (exactly what the swallowed error left behind).
    for (const rel of [".mcp.json", ".roo/mcp.json"]) {
      const file = path.join(ws, ...rel.split("/"));
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      delete (cfg.mcpServers ?? cfg.servers)["source-library"];
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    }
    const r = runCli("doctor", ws, ["--fix"]);
    for (const file of [path.join(ws, ".mcp.json"), path.join(ws, ".roo", "mcp.json")]) {
      assertEntry(file, version, r.out);
    }
  });

  it("spawning exactly the registered command answers MCP tools/list with the source-library tools", async () => {
    // Fails on v0.7.9: no entry was ever written, and the manifest's source
    // was the TypeScript src path, not the runnable build.
    const ws = fixtureWs("reg-spawn");
    const version = seedRuntime(ws);
    // Seed the runtime with the REAL built source-library server (the gate
    // builds server/ before the suite runs) and its dependencies, so the
    // registered command is exactly spawnable.
    const runtime = path.join(ws, ".agent-bridge", "runtime", version, "server");
    fs.cpSync(path.join(root, "server", "build", "source-library"), path.join(runtime, "build", "source-library"), { recursive: true });
    // server/package.json declares "type": "module", as in a real runtime:
    // Node 20 does not detect ES module syntax on its own, so without it the
    // copied build fails to load ("Cannot use import statement outside a module").
    fs.copyFileSync(path.join(root, "server", "package.json"), path.join(runtime, "package.json"));
    // "junction" works on Windows without admin rights; POSIX ignores the type.
    fs.symlinkSync(path.join(root, "server", "node_modules"), path.join(runtime, "node_modules"), "junction");
    const r = runCli("init", ws, ["--hosts", "claude-code"]);
    assert.strictEqual(r.code, 0, r.out);
    const entry = entryOf(path.join(ws, ".mcp.json"))!;
    assert.ok(entry, "source-library entry in .mcp.json");
    // Spawn EXACTLY the registered command, with the host variable expanded
    // to the real workspace (what the host does before starting the server).
    // stderr is captured (not ignored) so a child that dies at startup names
    // the cause in the failure message instead of a bare "Connection closed".
    const args = entry.args.map((a: string) => String(a).replace(/^\$\{CLAUDE_PROJECT_DIR[^}]*\}/, ws));
    const client = new Client({ name: "registry-spawn-test", version: "0.0.0" });
    const stderrChunks: string[] = [];
    const transport = new StdioClientTransport({ command: "node", args, stderr: "pipe" });
    transport.onerror = () => {}; // the close below reports it with stderr
    transport.stderr?.on("data", (c: Buffer) => stderrChunks.push(c.toString()));
    try {
      await client.connect(transport);
    } catch (e) {
      assert.fail(`spawn of the registered command failed: ${e}\nchild stderr:\n${stderrChunks.join("")}`);
    }
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    for (const name of ["query_corpus", "search_text", "catalogue", "validate_handback", "record_handback", "verify_ledger"]) {
      assert.ok(names.includes(name), `tools/list answers ${name} (got ${names.join(", ")})`);
    }
    await client.close();
  });

  it("a malformed manifest field is reported exactly once, naming the registry id", () => {
    // Fails on v0.7.9: the bare catch {} swallowed every error but a missing
    // manifest, so a malformed field was silently dropped. (The
    // exactly-once half fails on the first v0.7.10 cut, which read and
    // validated the manifest inside the per-host loop: two hosts, two
    // copies of the message.)
    const ws = fixtureWs("reg-malformed");
    seedRuntime(ws);
    // A fake bridge HOME: this tree without node_modules/.git/tmp, its
    // source-library manifest made malformed (startArgs an object — neither
    // a string nor an array). The copy filter excludes by the FIRST segment
    // of path.relative(root, src) — an `includes(path.sep + "tmp")` match
    // would exclude the clone's own root whenever the tree sits under any
    // folder named tmp (the runner uses tmp/).
    const home = mkdtemp("reg-malformed-home");
    const skipped = new Set(["node_modules", ".git", "tmp"]);
    fs.cpSync(root, home, {
      recursive: true,
      filter: (src: string) => {
        if (src === root) return true;
        const rel = path.relative(root, src);
        if (rel.startsWith("..")) return false; // outside the tree: never
        return !skipped.has(rel.split(path.sep)[0]);
      },
    });
    const manifestPath = path.join(home, "registry", "source-library", "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.startArgs = { nope: true };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    // Two hosts: the report must still name the id exactly ONCE.
    const r = runCli("init", ws, ["--hosts", "claude-code,zoo"], { AGENT_BRIDGE_HOME: home });
    assert.strictEqual(r.code, 0, r.out);
    const count = (r.out.match(/registry server "source-library" could not be registered/g) ?? []).length;
    assert.strictEqual(count, 1, `the report names the id exactly once with two hosts, got ${count}:\n${r.out}`);
    // And the entry is NOT written (a broken entry would be worse than none).
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    assert.ok(!cfg.mcpServers?.["source-library"], "no source-library entry from a malformed manifest");
    const cfg2 = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok(!cfg2.mcpServers?.["source-library"] && !cfg2.servers?.["source-library"], "no source-library entry in .mcp.json either");
  });

  it("doctor WARNs on a missing registration", () => {
    // Fails on v0.7.9: doctor had no registry-servers check, so a missing
    // registration was invisible.
    const ws = fixtureWs("reg-warn");
    seedRuntime(ws);
    // init first: doctor's checkSeats throws AGENT_BRIDGE_NOT_INITIALISED on
    // a never-initialised folder, so the check cannot run without it.
    const r0 = runCli("init", ws, ["--hosts", "zoo"]);
    assert.strictEqual(r0.code, 0, r0.out);
    // Delete the entry the way the --fix test does: the profile opts in, but
    // no host config has it.
    const rooFile = path.join(ws, ".roo", "mcp.json");
    const cfg = JSON.parse(fs.readFileSync(rooFile, "utf8"));
    delete cfg.mcpServers["source-library"];
    fs.writeFileSync(rooFile, JSON.stringify(cfg, null, 2) + "\n");
    const report = runDoctor(ws, { repo: root, workspaceFolders: [ws] });
    const check = report.checks.find((c) => c.name === "registry-servers");
    assert.ok(check, "a registry-servers check exists");
    assert.strictEqual(check.status, "WARN", `WARN on the missing registration, got ${check.status}: ${check.detail}`);
    assert.match(check.detail, /source-library/, "the WARN names the missing server");
    // With the entry present (through init again), the check is OK.
    const r = runCli("init", ws, ["--hosts", "zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    const report2 = runDoctor(ws, { repo: root, workspaceFolders: [ws] });
    const check2 = report2.checks.find((c) => c.name === "registry-servers")!;
    assert.strictEqual(check2.status, "OK", `OK once registered: ${check2.detail}`);
  });

  it("a string registry entry (\"source-library\", not {id}) is written like any other", () => {
    // Fails on eb22855: writeProfileRegistryServers skipped entries without a
    // string .id, so the plain-string form doctor accepts left a WARN that
    // --fix could never clear.
    const ws = mkdtemp("reg-string");
    const dir = path.join(ws, "corpus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "doc.md"), "# Heading\n\nfixture body text\n");
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [{ id: "src-1", title: "Fixture Source", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] }));
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: ["source-library"] }));
    const version = seedRuntime(ws);
    const r = runCli("init", ws, ["--hosts", "claude-code"]);
    assert.strictEqual(r.code, 0, r.out);
    assertEntry(path.join(ws, ".mcp.json"), version, r.out);
  });

  it("the entry points at the workspace's own runtime version, not the CLI's", () => {
    // Fails on c484e2b: the writer used the CLI's own version, so a workspace
    // whose installed (or pinned) runtime differs got a path to a runtime
    // folder it does not have. The agent-bridge entry beside it already used
    // the workspace's runtime.
    const ws = fixtureWs("reg-ver");
    const installed = "0.0.1";
    seedRuntime(ws, installed);
    const r = runCli("init", ws, ["--hosts", "claude-code"]);
    assert.strictEqual(r.code, 0, r.out);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    const bridgeArgs: string[] = (cfg.mcpServers ?? cfg.servers)["agent-bridge"].args;
    assert.ok(bridgeArgs[0].includes(`/runtime/${installed}/`), `the agent-bridge entry uses the installed runtime, got ${bridgeArgs[0]}`);
    assertEntry(path.join(ws, ".mcp.json"), installed, r.out);
  });
});
