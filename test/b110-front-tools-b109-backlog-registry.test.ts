// #110 + #109 (2026-10-31, zoo):
//
// #110 "wait_for_messages drops out of the worker's alwaysAllow": the issue's
// first hypothesis — the front advertises fewer tools than BRIDGE_TOOLS, so
// the host prunes alwaysAllow to what it sees — is tested head-on here: the
// REAL front (server/build/front.js) is started over the SDK's stdio client
// against a seeded workspace, its tools/list is compared with BRIDGE_TOOLS,
// and doctor's alwaysAllow finding names the host as the remover when a tool
// is missing (the lead's comment 2: the tab-style writer is Zoo's own
// toggleToolAlwaysAllow, Tier B record
// corpora/vendor/zoo-code/observed/mcp-alwaysallow-writer-3.93.md).
//
// #109 "registry backlog.md entry: wrong MCP start command and wrong tool
// names": registry/tools.json must start backlog.md the way 1.55.3 actually
// ships (cli.js mcp start --cwd, no mcp-server.js — read log
// corpora/vendor/backlog-md/READ-LOG.md: the package holds cli.js,
// resolveBinary.cjs, postuninstall.cjs), and its alwaysAllow must equal the
// server's real tools/list at the pinned version, recorded as a fixture
// captured from the running server (never recall).
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { createRequire } from "node:module";
import { seedRuntime } from "./helpers/seed-runtime.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// #110: the front test runs the built front.js with node (the front's own
// entry is meant to run built), so the SDK is imported by absolute path from
// server/node_modules — the same resolved copy the built server uses.
const FRONT = path.join(root, "server", "build", "front.js");
const SDK_ESM = path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
const { BRIDGE_TOOLS, toolsList } = require(path.join(root, "server", "build", "hosts.js"));
const { checkAlwaysAllow } = require(path.join(root, "server", "build", "doctor.js"));

// The same fake npm the #95 tests use (never the network).
const fakeNpmInstallModule = path.join(root, "test", "fixtures", "v073-fake-npm.cjs");

const runCli = (ws: string, args: string[], env: Record<string, string> = {}) => {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  try {
    return { code: 0, out: execFileSync(process.execPath, [path.join(root, "cli", "agent-bridge.mjs"), "--workspace", ws, ...args], { encoding: "utf8", env: { ...process.env, ...env } }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

/** The recorded backlog.md 1.55.3 tools/list fixture (its sha256 pins it). */
const recordedToolsList = (): string[] => {
  const file = path.join(root, "test", "fixtures", "backlog-md-1.55.3-tools-list.json");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(Array.isArray(parsed.tools) && parsed.tools.length > 0, `a recorded tools list in ${file}`);
  return parsed.tools;
};

describe("#110: the front advertises exactly the bridge's tools", () => {
  it("front.js tools/list equals BRIDGE_TOOLS (no tool, least of all wait_for_messages, is filtered)", { timeout: 60000 }, async () => {
    assert.ok(fs.existsSync(FRONT), "run `npm run setup` first (server/build/front.js)");
    // A seeded workspace gives the front a release folder to start its core
    // from; the tool list is the core's, forwarded verbatim. Unlike the
    // config-writing tests (whose seeded index.js is a stub), the core here
    // must really run, so the seeded runtime carries this tree's own built
    // server: the whole server/build directory plus the SDK, zod and yaml the
    // build resolves through server/node_modules.
    const ws = mkdtemp("ab-b110-");
    const version = seedRuntime(ws);
    const runtime = path.join(ws, ".agent-bridge", "runtime", version);
    fs.cpSync(path.join(root, "server", "build"), path.join(runtime, "server", "build"), { recursive: true });
    fs.cpSync(path.join(root, "server", "node_modules"), path.join(runtime, "server", "node_modules"), { recursive: true });
    fs.copyFileSync(path.join(root, "server", "package.json"), path.join(runtime, "server", "package.json"));
    // Windows: a dynamic import needs a file:// URL, not a bare path
    // (ERR_UNSUPPORTED_ESM_URL_SCHEME otherwise) — v0.7.5 defect 2, #122.
    const { Client } = await import(pathToFileURL(path.join(SDK_ESM, "client", "index.js")).href);
    const { StdioClientTransport } = await import(pathToFileURL(path.join(SDK_ESM, "client", "stdio.js")).href);
    const transport = new StdioClientTransport({ command: process.execPath, args: [FRONT, "--front-workspace", ws], stderr: "inherit" });
    const client = new Client({ name: "test-110", version: "1.0.0" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = (listed.tools ?? []).map((t: { name: string }) => t.name).sort();
      assert.deepStrictEqual(names, [...BRIDGE_TOOLS].sort(), "the front forwards the core's tools/list verbatim");
    } finally {
      await client.close();
    }
  });

  it("doctor's alwaysAllow finding names the host interface as the remover, not the bridge", () => {
    // A config missing exactly wait_for_messages — the #110 signature. The
    // finding must still FAIL (the tool must be re-allowed), but say WHO
    // removed it: a host always-allow toggle (Zoo's updateServerToolList),
    // with the repair noted, never a bridge fault.
    const ws = mkdtemp("ab-b110-doc-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".roo", "mcp.json"),
      JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: toolsList().filter((t) => t !== "wait_for_messages") } } }),
    );
    const r = checkAlwaysAllow(ws);
    assert.strictEqual(r.status, "FAIL", r.detail);
    assert.match(r.detail, /wait_for_messages/, "the missing tool is named");
    assert.match(r.detail, /host (interface )?toggle|host removed/i, `the finding attributes the removal to the host: ${r.detail}`);
  });
});

describe("#109: the registry backlog.md entry matches what 1.55.3 ships", () => {
  it("starts cli.js with `mcp start --cwd` and the host workspace variable — no mcp-server.js", () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
    const board = catalog.tools.find((t: any) => t.id === "backlog.md");
    assert.ok(board, "backlog.md in the catalog");
    assert.strictEqual(board.version, "1.55.3", "the pinned version");
    assert.strictEqual(board.mcp.command, "node", "started by node");
    const args: string[] = board.mcp.args;
    assert.match(args[0], /cli\.js$/, `the launcher is cli.js (README.md:46), got ${args[0]}`);
    assert.deepStrictEqual(args.slice(1, 3), ["mcp", "start"], `mcp start subcommand, got ${JSON.stringify(args)}`);
    assert.ok(args.includes("--cwd"), `--cwd pins the project (README.md MCP section), got ${JSON.stringify(args)}`);
    assert.ok(args.some((a) => /\$\{workspaceFolder\}|\$\{CLAUDE_PROJECT_DIR/.test(a)), "the cwd is the host workspace variable, never a literal path");
    assert.ok(!args.some((a) => /mcp-server\.js/.test(a)), "1.55.3 ships no mcp-server.js (READ-LOG.md)");
  });

  it("alwaysAllow equals the recorded tools/list of backlog.md 1.55.3 (task_create, task_edit, task_list — not the invented names)", () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
    const board = catalog.tools.find((t: any) => t.id === "backlog.md");
    assert.ok(board, "backlog.md in the catalog");
    const recorded = recordedToolsList().sort();
    assert.deepStrictEqual([...board.mcp.alwaysAllow].sort(), recorded, "alwaysAllow is the server's real tools/list");
    // The wrong names the issue found, never again.
    for (const invented of ["create_task", "list_tasks", "update_task", "get_task", "backlog_help"]) {
      assert.ok(!board.mcp.alwaysAllow.includes(invented), `${invented} is not a 1.55.3 tool`);
    }
  });

  it("init writes the corrected backlog.md entry into host configs", () => {
    const ws = mkdtemp("ab-b109-init-");
    seedRuntime(ws);
    const r = runCli(ws, ["init", "--hosts", "claude-code,zoo"], { AGENT_BRIDGE_NPM_INSTALL: fakeNpmInstallModule, AB_V073_INSTALLS: "" });
    assert.strictEqual(r.code, 0, r.out);
    const files = [path.join(ws, ".mcp.json"), path.join(ws, ".roo", "mcp.json")];
    for (const f of files) {
      const entry = (JSON.parse(fs.readFileSync(f, "utf8")).mcpServers ?? {})["backlog.md"];
      assert.ok(entry, `backlog entry in ${f}`);
      assert.match(JSON.stringify(entry.args), /cli\.js/, `cli.js is started: ${JSON.stringify(entry.args)}`);
      assert.ok(!/mcp-server\.js/.test(JSON.stringify(entry.args)), "no mcp-server.js in the written config");
      assert.match(JSON.stringify(entry.args), /"mcp",\s*"start"/, `mcp start: ${JSON.stringify(entry.args)}`);
      assert.match(JSON.stringify(entry.args), /--cwd/, `--cwd: ${JSON.stringify(entry.args)}`);
      // alwaysAllow is written only where the host's format carries the key
      // (.roo/mcp.json); claude-code's .mcp.json has none by design.
      if (f.endsWith(path.join(".roo", "mcp.json"))) {
        const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
        const board = catalog.tools.find((t: any) => t.id === "backlog.md");
        assert.deepStrictEqual(entry.alwaysAllow, board.mcp.alwaysAllow, `alwaysAllow copied from the catalog in ${f}`);
      }
    }
  });

  it("the pinned entry's command file exists in an installed 1.55.3 (the fake lays cli.js down where a real install puts it)", () => {
    // Hermetic form of the issue's first test: init installs through the fake
    // npm (which lays out cli.js exactly where `npm install --prefix` puts
    // it), then every arg of the catalog entry that names a file must exist
    // on disk in that installed layout.
    const ws = mkdtemp("ab-b109-file-");
    seedRuntime(ws);
    const r = runCli(ws, ["init", "--hosts", "zoo"], { AGENT_BRIDGE_NPM_INSTALL: fakeNpmInstallModule, AB_V073_INSTALLS: "" });
    assert.strictEqual(r.code, 0, r.out);
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8"));
    const board = catalog.tools.find((t: any) => t.id === "backlog.md");
    const wsVar = /\$\{workspaceFolder\}/; // zoo's config uses this variable
    for (const arg of board.mcp.args) {
      if (!wsVar.test(arg)) continue;
      const file = arg.replace("${workspaceFolder}", ws);
      assert.ok(fs.existsSync(file), `the pinned entry's file exists after install: ${file}`);
    }
  });
});
