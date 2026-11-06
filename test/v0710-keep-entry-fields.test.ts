// v0.7.10 (#184): writeProfileRegistryServers replaces the whole host-config
// entry (d[section][m.mcpId] = { command, args }), so any field an owner or
// host added to the entry is lost. The live case: a .roo/mcp.json
// source-library entry with a hand-added alwaysAllow list. The writer must
// set only command and args on the existing entry (creating it when missing)
// and keep every other field exactly as it was.
//
// Before the fix:
// - the field-keeping tests (init and --fix) FAIL: the whole-entry
//   assignment drops alwaysAllow and disabled.
// - the rewrite tests (init and --fix) already PASS: they guard that the
//   path still moves to the active runtime and other servers are untouched.
// - the non-object tests (string, array, null): they guard that the fix
//   replaces an entry it cannot merge into.
// Field values are compared after parsing: the writer re-serialises the
// whole file, so the bytes of the file are not kept.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtemp } from "./helpers/temp-dir.js";
import { seedRuntime } from "./helpers/seed-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

function runCli(sub: string, ws: string, args: string[]): { code: number | null; out: string } {
  const argv = sub === "doctor"
    ? [cli, "--workspace", ws, "doctor", ...args]
    : [cli, sub, ws, ...args];
  const r = spawnSync(process.execPath, argv, { encoding: "utf8" });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function fixtureWs(prefix: string): string {
  const ws = mkdtemp(prefix);
  const dir = path.join(ws, "corpus");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), "# Heading\n\nfixture body text\n");
  fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [{ id: "src-1", title: "Fixture Source", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] }));
  fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
  return ws;
}

/** Write a hand-made source-library entry pointing at a stale runtime path,
 * plus an unrelated other-server, into .roo/mcp.json. */
function seedRooEntry(ws: string, extra: Record<string, unknown>): void {
  const rooDir = path.join(ws, ".roo");
  fs.mkdirSync(rooDir, { recursive: true });
  const cfg = {
    mcpServers: {
      "source-library": {
        command: "node",
        args: [`\${workspaceFolder}/.agent-bridge/runtime/0.0.1/server/build/source-library/index.js`, "--workspace", "\${workspaceFolder}"],
        ...extra,
      },
      "other-server": { command: "node", args: ["/somewhere/else/server.js", "--verbose"] },
    },
  };
  const file = path.join(rooDir, "mcp.json");
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

function seedMcpEntry(ws: string): void {
  const cfg = {
    mcpServers: {
      "source-library": {
        command: "node",
        args: [`\${CLAUDE_PROJECT_DIR:-.}/.agent-bridge/runtime/0.0.1/server/build/source-library/index.js`, "--workspace", "\${CLAUDE_PROJECT_DIR:-.}"],
      },
      "other-server": { command: "node", args: ["/somewhere/else/server.js", "--verbose"] },
    },
  };
  const file = path.join(ws, ".mcp.json");
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
}

function assertRewritten(file: string, version: string, ctx: string): void {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const servers = cfg.mcpServers ?? cfg.servers ?? {};
  const keys = Object.keys(servers).filter((k) => k === "source-library");
  assert.strictEqual(keys.length, 1, `exactly one source-library key in ${file}\n${ctx}`);
  const entry = servers["source-library"];
  assert.ok(entry, `source-library entry in ${file}\n${ctx}`);
  assert.strictEqual(entry.command, "node", `${file}: node runtime\n${ctx}`);
  assert.strictEqual(
    entry.args[0].endsWith(`/.agent-bridge/runtime/${version}/server/build/source-library/index.js`),
    true,
    `${file}: the active runtime build path, got ${entry.args[0]}\n${ctx}`,
  );
  assert.ok(entry.args.includes("--workspace"), `${file}: --workspace arg\n${ctx}`);
}

function assertOtherUntouched(file: string, ctx: string): void {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const servers = cfg.mcpServers ?? cfg.servers ?? {};
  assert.deepStrictEqual(
    servers["other-server"],
    { command: "node", args: ["/somewhere/else/server.js", "--verbose"] },
    `${file}: other-server untouched\n${ctx}`,
  );
}

describe("v0.7.10 #184: the registry writer keeps an existing entry's other fields", () => {
  it("init rewrites a hand-written source-library entry (both configs) to the active runtime, one entry per file", () => {
    const ws = fixtureWs("keep-init");
    const version = seedRuntime(ws);
    seedMcpEntry(ws);
    seedRooEntry(ws, {});
    const r = runCli("init", ws, ["--hosts", "claude-code,zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    assertRewritten(path.join(ws, ".mcp.json"), version, r.out);
    assertRewritten(path.join(ws, ".roo", "mcp.json"), version, r.out);
    assertOtherUntouched(path.join(ws, ".mcp.json"), r.out);
    assertOtherUntouched(path.join(ws, ".roo", "mcp.json"), r.out);
  });

  it("doctor --fix rewrites a hand-written source-library entry to the active runtime, one entry per file", () => {
    const ws = fixtureWs("keep-fix");
    const version = seedRuntime(ws);
    const r0 = runCli("init", ws, ["--hosts", "claude-code,zoo"]);
    assert.strictEqual(r0.code, 0, r0.out);
    // Overwrite both configs with hand-written stale entries after init.
    seedMcpEntry(ws);
    seedRooEntry(ws, {});
    const r = runCli("doctor", ws, ["--fix"]);
    assertRewritten(path.join(ws, ".mcp.json"), version, r.out);
    assertRewritten(path.join(ws, ".roo", "mcp.json"), version, r.out);
    assertOtherUntouched(path.join(ws, ".mcp.json"), r.out);
    assertOtherUntouched(path.join(ws, ".roo", "mcp.json"), r.out);
  });

  it("init keeps alwaysAllow and disabled on a .roo source-library entry", () => {
    const ws = fixtureWs("keep-fields-init");
    const version = seedRuntime(ws);
    const extra = { alwaysAllow: ["query_corpus", "search_text"], disabled: false };
    seedRooEntry(ws, extra);
    const r = runCli("init", ws, ["--hosts", "zoo"]);
    assert.strictEqual(r.code, 0, r.out);
    const file = path.join(ws, ".roo", "mcp.json");
    // The writer must have run: the path moved to the active runtime.
    assertRewritten(file, version, r.out);
    const entry = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["source-library"];
    assert.deepStrictEqual(
      entry.alwaysAllow,
      ["query_corpus", "search_text"],
      `alwaysAllow kept (got ${JSON.stringify(entry.alwaysAllow)})\n${r.out}`,
    );
    assert.strictEqual(entry.disabled, false, `disabled kept (got ${JSON.stringify(entry.disabled)})\n${r.out}`);
  });

  it("doctor --fix keeps alwaysAllow and disabled on a .roo source-library entry", () => {
    const ws = fixtureWs("keep-fields-fix");
    const version = seedRuntime(ws);
    const r0 = runCli("init", ws, ["--hosts", "zoo"]);
    assert.strictEqual(r0.code, 0, r0.out);
    const extra = { alwaysAllow: ["query_corpus", "search_text"], disabled: false };
    seedRooEntry(ws, extra);
    const r = runCli("doctor", ws, ["--fix"]);
    const file = path.join(ws, ".roo", "mcp.json");
    // The writer must have run: the path moved to the active runtime.
    assertRewritten(file, version, r.out);
    const entry = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["source-library"];
    assert.deepStrictEqual(
      entry.alwaysAllow,
      ["query_corpus", "search_text"],
      `alwaysAllow kept (got ${JSON.stringify(entry.alwaysAllow)})\n${r.out}`,
    );
    assert.strictEqual(entry.disabled, false, `disabled kept (got ${JSON.stringify(entry.disabled)})\n${r.out}`);
  });

  for (const [label, value] of [["a string", "node server.js"], ["an array", ["node", "server.js"]], ["null", null]] as const) {
    it(`init replaces a source-library entry that is ${label}`, () => {
      const ws = fixtureWs("keep-nonobject");
      const version = seedRuntime(ws);
      const file = path.join(ws, ".roo", "mcp.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ mcpServers: { "source-library": value, "other-server": { command: "node", args: ["/somewhere/else/server.js", "--verbose"] } } }));
      const r = runCli("init", ws, ["--hosts", "zoo"]);
      assert.strictEqual(r.code, 0, r.out);
      assertRewritten(file, version, r.out);
      assert.ok(!Array.isArray(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["source-library"]), `${file}: the entry is an object\n${r.out}`);
      assertOtherUntouched(file, r.out);
    });
  }
});
