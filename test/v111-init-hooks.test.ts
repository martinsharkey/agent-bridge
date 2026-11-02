// #111 → #119 (owner ruling, 2026-11-01: "The bridge changes hooks not me.
// I've never changed a hook ever."): init writes the hooks for a new
// workspace BY DEFAULT (this reverses #111's --hooks default); `--no-hooks`
// is the opt-out. The host's own hooks are kept byte-for-byte — only
// agent-bridge hook commands are replaced. Also kept from #111/#102: an
// existing workspace with a missing runtime exits non-zero with a named
// reason, never a success line.
//
// Runs the real CLI (`cli/agent-bridge.mjs init`) in a temp workspace, the
// same shape fresh-install.test.ts uses, with a seeded workspace runtime so
// init's config write has a target. Hooks are written only into temp
// workspaces here, never a real workspace's .claude/settings.json.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const ownVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

/** A temp workspace with a seeded runtime and HOME, ready for init. */
function makeWs() {
  const ws = mkdtemp("ab-111-");
  const home = mkdtemp("ab-111-home-");
  const runtime = path.join(ws, ".agent-bridge", "runtime", ownVersion);
  fs.mkdirSync(path.join(runtime, "server", "build"), { recursive: true });
  fs.mkdirSync(path.join(runtime, "cli"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "agent-bridge", version: ownVersion }));
  fs.writeFileSync(path.join(runtime, "server", "build", "index.js"), "");
  fs.copyFileSync(cli, path.join(runtime, "cli", "agent-bridge.mjs"));
  // The mailbox module the CLI loads for the owner-channel line.
  try {
    fs.copyFileSync(path.join(root, "server", "build", "mailbox.js"), path.join(runtime, "server", "build", "mailbox.js"));
  } catch { /* no build in this tree: the console line is still asserted */ }
  const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
  delete env.VSCODE_EXTENSIONS_DIR;
  delete env.AGENT_BRIDGE_ORIGIN;
  return { ws, home, env };
}

const HOOK_FILE = path.join(".claude", "settings.json");

describe("#119 (reversing #111): init writes hooks by default; --no-hooks is the opt-out", () => {
  it("by default, init arms the hooks and keeps the host's own hooks byte-for-byte", { timeout: 60000 }, () => {
    const { ws, env } = makeWs();
    // Pre-existing host-own hook content: init must keep it, and add the
    // bridge's hooks around it (only agent-bridge commands are replaced).
    const hostOwn = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo host-own", timeout: 5 }] }] } };
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(ws, HOOK_FILE), JSON.stringify(hostOwn, null, 2));
    const r = spawnSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code"], { encoding: "utf8", env });
    assert.strictEqual(r.status, 0, `init exited ${r.status}: ${r.stderr}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, HOOK_FILE), "utf8"));
    const commands = (cfg.hooks?.SessionStart ?? []).flatMap((g: any) => g.hooks ?? []).map((h: any) => h.command);
    assert.ok(commands.includes("echo host-own"), "the host's own hook command survives");
    assert.ok(commands.some((c: string) => c.includes("session-start") && c.includes("agent-bridge.mjs")), "the bridge's SessionStart hook is armed");
    assert.ok(((cfg.hooks?.PostToolUse ?? []) as any[]).length > 0, "journal hooks armed");
    // The MCP config was still written: init did its real job.
    const mcp = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok(mcp.mcpServers["agent-bridge"], "agent-bridge MCP entry written");
  });

  it("with --no-hooks, .claude/settings.json keeps only the host's own hooks and the opt-out line is printed", { timeout: 60000 }, () => {
    const { ws, env } = makeWs();
    // Pre-existing hooks content the host wrote itself: init must not add any
    // bridge hook to it.
    const before = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo host-own", timeout: 5 }] }] } }, null, 2);
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(ws, HOOK_FILE), before);
    const r = spawnSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code", "--no-hooks"], { encoding: "utf8", env });
    assert.strictEqual(r.status, 0, `init exited ${r.status}: ${r.stderr}`);
    assert.strictEqual(fs.readFileSync(path.join(ws, HOOK_FILE), "utf8"), before, "hook file must be byte-identical with --no-hooks");
    assert.match(r.stdout, /hooks: unchanged \(--no-hooks given/, "the opt-out line is printed");
    const mcp = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok(mcp.mcpServers["agent-bridge"], "agent-bridge MCP entry written");
  });

  it("the legacy --hooks flag is still accepted (no-op: hooks are on by default)", { timeout: 60000 }, () => {
    const { ws, env } = makeWs();
    const r = spawnSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code", "--hooks"], { encoding: "utf8", env });
    assert.strictEqual(r.status, 0, `init exited ${r.status}: ${r.stderr}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, HOOK_FILE), "utf8"));
    const commands = (cfg.hooks?.SessionStart ?? []).flatMap((g: any) => g.hooks ?? []).map((h: any) => h.command);
    assert.ok(commands.some((c: string) => c.includes("session-start")), "SessionStart hook armed");
  });

  it("an existing workspace with a missing runtime exits non-zero with a named reason", { timeout: 60000 }, () => {
    const { ws, env } = makeWs();
    // The runtime seeded by makeWs is deleted again: an existing workspace
    // (the .agent-bridge marker is there) whose runtime is gone, with no
    // reachable release origin to reinstall from.
    fs.rmSync(path.join(ws, ".agent-bridge", "runtime"), { recursive: true, force: true });
    // An unreachable origin so the install attempt fails fast, offline.
    const r = spawnSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code"], {
      encoding: "utf8",
      env: { ...env, AGENT_BRIDGE_ORIGIN: path.join(ws, "no-such-origin.git") },
    });
    assert.notStrictEqual(r.status, 0, "init must not report success with a missing runtime");
    assert.ok(
      /runtime is missing|no release origin|cannot reach|release tag reachable/i.test(r.stderr),
      `a named reason on stderr, got: ${r.stderr}`,
    );
    // Nothing was written: no success path ran.
    assert.ok(!fs.existsSync(path.join(ws, ".mcp.json")), "no config written when the runtime is missing");
  });
});
