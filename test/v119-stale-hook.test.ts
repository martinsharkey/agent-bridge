// #119 (lead's report, 2026-11-01, scope extended by the owner ruling the
// same day: "The bridge changes hooks not me. I've never changed a hook
// ever."): a SessionStart hook that runs a stale home CLI (0.6.1) downgrades
// the workspace's MCP configs to an older runtime through its self-heal, and
// doctor reports OK. Four fixes, each with a test that was written first and
// seen failing:
//
//  1. doctor FAILs when a hook command runs an agent-bridge CLI that is not
//     the workspace runtime's CLI (the path cliFor() builds); `doctor --fix`
//     REPAIRS it — the bridge is the actor, no --hooks gate.
//  2. doctor FAILs when an MCP config points at a runtime older than the
//     newest installed under .agent-bridge/runtime/; doctor --fix repoints it.
//  3. No-downgrade guard: the self-heal and init never write a config pointing
//     at a runtime older than the one the config points at now. A runtime.pin
//     in policy is the only way to hold an older version.
//  4. The hook command written by `doctor --fix` (always) and `init` (by
//     default) is the workspace runtime CLI (never a home or older-runtime
//     path).
//
// Temp workspaces only; the real CLI runs with an isolated HOME. Hooks are
// written only into these temp workspaces, never a real one.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { spawnSync } from "node:child_process";
import { seedRuntime } from "./helpers/seed-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const HOOK_FILE = path.join(".claude", "settings.json");

/**
 * A temp workspace with runtimes 0.7.2 and 0.7.4 installed, both MCP configs
 * pointing at 0.7.2 (the state the lead's workaround reversed), claude-code
 * and zoo recorded, and an isolated HOME so no real home install leaks in.
 */
function makeWs() {
  const ws = mkdtemp("ab-119-");
  const home = mkdtemp("ab-119-home-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".agent-bridge", "policy.json"),
    JSON.stringify({ workspace: "v119", lead: "claude", initHosts: ["claude-code", "zoo"] }),
  );
  fs.writeFileSync(
    path.join(ws, ".agent-bridge", "init.json"),
    JSON.stringify({ bridgeVersion: "0.7.2", hosts: ["claude-code", "zoo"], at: new Date().toISOString() }),
  );
  seedRuntime(ws, "0.7.2");
  seedRuntime(ws, "0.7.4");
  const claudeEntry = (v: string) => ({
    command: "node",
    args: [
      `\${CLAUDE_PROJECT_DIR:-.}/.agent-bridge/runtime/${v}/server/build/index.js`,
      "--workspace", "${CLAUDE_PROJECT_DIR:-.}",
      "--front-workspace", "${CLAUDE_PROJECT_DIR:-.}",
    ],
  });
  const rooEntry = (v: string) => ({
    command: "node",
    args: [
      `\${workspaceFolder}/.agent-bridge/runtime/${v}/server/build/index.js`,
      "--workspace", "${workspaceFolder}",
      "--front-workspace", "${workspaceFolder}",
    ],
    alwaysAllow: [],
  });
  fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": claudeEntry("0.7.2") } }, null, 2));
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": rooEntry("0.7.2") } }, null, 2));
  const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
  delete env.VSCODE_EXTENSIONS_DIR;
  delete env.AGENT_BRIDGE_ORIGIN;
  return { ws, home, env, claudeEntry, rooEntry };
}

/** Run the real CLI in the workspace; never throws. Captures stdout+stderr. */
function runCli(ws: string, env: Record<string, string>, args: string[]) {
  const r = spawnSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Every hook command in a host hook file that runs an agent-bridge CLI. */
function hookCommands(file: string): string[] {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const out: string[] = [];
  for (const ev of Object.keys(cfg.hooks ?? {})) {
    for (const g of cfg.hooks[ev] ?? []) {
      for (const h of g?.hooks ?? []) {
        if (typeof h?.command === "string") out.push(h.command);
      }
    }
  }
  return out;
}

describe("#119 point 1: doctor FAILs a hook that runs a non-workspace CLI", () => {
  it("a stale home-CLI hook FAILs, naming the hook file and the command, with the bridge-actor fix line", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.js")).href);
    const { ws } = makeWs();
    const staleCommand = `node ${path.join(ws, "stale-home", "cli", "agent-bridge.mjs")} session-start`;
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: staleCommand, timeout: 10 }] }] } }),
    );
    const r = doctor.checkHooksRuntime(ws);
    assert.strictEqual(r.status, "FAIL", r.detail);
    assert.match(r.detail, /\.claude\/settings\.json/, "the hook file is named");
    assert.match(r.detail, /session-start/, "the offending command is named");
    assert.match(r.fix ?? "", /agent-bridge doctor --fix/, "the fix line names doctor --fix");
    assert.match(r.fix ?? "", /the bridge repairs this itself/, "the fix line names the bridge as the actor");
  });

  it("a hook running the workspace runtime CLI (the path cliFor() builds) is OK", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.js")).href);
    const { ws } = makeWs();
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PROJECT_DIR}/.agent-bridge/runtime/0.7.4/cli/agent-bridge.mjs session-start", timeout: 10 }] }],
          PostToolUse: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PROJECT_DIR}/.agent-bridge/runtime/0.7.4/cli/agent-bridge.mjs journal-hook", timeout: 10 }] }],
        },
      }),
    );
    const r = doctor.checkHooksRuntime(ws);
    assert.strictEqual(r.status, "OK", `${r.detail} — ${r.fix ?? ""}`);
  });

  it("a hook running an OLDER workspace runtime (0.7.2 with 0.7.4 installed) also FAILs", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.js")).href);
    const { ws } = makeWs();
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PROJECT_DIR}/.agent-bridge/runtime/0.7.2/cli/agent-bridge.mjs session-start", timeout: 10 }] }] } }),
    );
    const r = doctor.checkHooksRuntime(ws);
    assert.strictEqual(r.status, "FAIL", r.detail);
  });

  it("the whole `doctor` CLI exits 1 on the stale-hook fixture", () => {
    const { ws, env } = makeWs();
    const staleCommand = `node ${path.join(ws, "stale-home", "cli", "agent-bridge.mjs")} session-start`;
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: staleCommand, timeout: 10 }] }] } }),
    );
    const r = runCli(ws, env, ["doctor"]);
    assert.strictEqual(r.code, 1, `doctor must exit 1, got ${r.code}:\n${r.out}`);
    assert.match(r.out, /FAIL\s+hooks-runtime/, "the hooks check FAILs by name");
  });
});

describe("#119 point 2: doctor FAILs a config on an older runtime, and --fix repoints it", () => {
  it("configs on 0.7.2 with 0.7.4 installed FAIL with the fix line", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.js")).href);
    const { ws } = makeWs();
    const r = doctor.checkMcpConfigVersions(ws);
    assert.strictEqual(r.status, "FAIL", r.detail);
    assert.match(r.detail, /0\.7\.2/, "the older version is named");
    assert.match(r.detail, /0\.7\.4/, "the newest installed is named");
    assert.match(r.fix ?? "", /agent-bridge doctor --fix/, "the fix line names doctor --fix");
    assert.match(r.fix ?? "", /runtime\.pin/, "the fix line names the pin as the only hold");
  });

  it("a runtime.pin holding the config at the older version is OK", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "src", "doctor.js")).href);
    const { ws } = makeWs();
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    pol.runtime = { pin: "0.7.2" };
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(pol));
    const r = doctor.checkMcpConfigVersions(ws);
    assert.strictEqual(r.status, "OK", `${r.detail} — ${r.fix ?? ""}`);
  });

  it("doctor --fix repoints every config at the newest installed runtime (0.7.4)", () => {
    const { ws, env } = makeWs();
    const r = runCli(ws, env, ["doctor", "--fix"]);
    assert.match(r.out, /agent-bridge entry restored/, "the repair ran");
    const mcp = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    const roo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    assert.match(mcp.mcpServers["agent-bridge"].args[0], /runtime\/0\.7\.4\//, ".mcp.json repointed to 0.7.4");
    assert.match(roo.mcpServers["agent-bridge"].args[0], /runtime\/0\.7\.4\//, ".roo/mcp.json repointed to 0.7.4");
    const after = runCli(ws, env, ["doctor", "--json"]);
    const versions = JSON.parse(after.out).checks.find((c: any) => c.name === "mcp-config-versions");
    assert.strictEqual(versions.status, "OK", versions.detail);
  });
});

describe("#119 point 3: the self-heal never downgrades a config", () => {
  it("a self-heal run whose activeRuntimeVersion is older leaves the newer configs untouched", () => {
    // Configs point at 0.7.4; only 0.7.2 is installed, so the repair target
    // (the newest installed) is OLDER than what the configs name. The #119
    // incident's shape: the heal must not rewrite them down to 0.7.2.
    const { ws, env } = makeWs();
    fs.rmSync(path.join(ws, ".agent-bridge", "runtime", "0.7.4"), { recursive: true, force: true });
    const mcpPath = path.join(ws, ".mcp.json");
    const rooPath = path.join(ws, ".roo", "mcp.json");
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { "agent-bridge": {
      command: "node",
      args: ["${CLAUDE_PROJECT_DIR:-.}/.agent-bridge/runtime/0.7.4/server/build/index.js", "--workspace", "${CLAUDE_PROJECT_DIR:-.}", "--front-workspace", "${CLAUDE_PROJECT_DIR:-.}"],
    } } }, null, 2));
    fs.writeFileSync(rooPath, JSON.stringify({ mcpServers: { "agent-bridge": {
      command: "node",
      args: ["${workspaceFolder}/.agent-bridge/runtime/0.7.4/server/build/index.js", "--workspace", "${workspaceFolder}", "--front-workspace", "${workspaceFolder}"],
      alwaysAllow: [],
    } } }, null, 2));
    const beforeMcp = fs.readFileSync(mcpPath, "utf8");
    const beforeRoo = fs.readFileSync(rooPath, "utf8");
    const r = runCli(ws, env, ["session-start"]);
    assert.strictEqual(r.code, 0, "session-start always exits 0");
    assert.strictEqual(fs.readFileSync(mcpPath, "utf8"), beforeMcp, ".mcp.json untouched: no downgrade");
    assert.strictEqual(fs.readFileSync(rooPath, "utf8"), beforeRoo, ".roo/mcp.json untouched: no downgrade");
    assert.match(r.out, /0\.7\.4/, "the summary or warning names the version kept");
  });

  it("a runtime.pin is the only way the repair may write the older version: a pinned downgrade is allowed", async () => {
    // With runtime.pin = 0.7.2, a config on 0.7.2 is left exactly as it is
    // even when 0.7.4 is installed (point 2's OK case, through the fix path).
    const { ws, env } = makeWs();
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    pol.runtime = { pin: "0.7.2" };
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(pol));
    const r = runCli(ws, env, ["doctor", "--fix"]);
    // The pinned entry is already correct for the pin; the fix must not move
    // it to 0.7.4 against the pin.
    const mcp = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.match(mcp.mcpServers["agent-bridge"].args[0], /runtime\/0\.7\.2\//, "the pin holds the config at 0.7.2");
  });
});

describe("#119 point 4: doctor --fix (no gate) and init write the workspace runtime CLI", () => {
  it("doctor --fix replaces a stale hook with the workspace runtime CLI command, with no --hooks gate", () => {
    const { ws, env } = makeWs();
    const staleCommand = `node ${path.join(ws, "stale-home", "cli", "agent-bridge.mjs")} session-start`;
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: staleCommand, timeout: 10 }] }] } }),
    );
    // #119 (owner ruling, 2026-11-01): the bridge repairs hooks itself —
    // doctor --fix with NO --hooks flag rewrites them.
    runCli(ws, env, ["doctor", "--fix"]);
    const commands = hookCommands(path.join(ws, HOOK_FILE));
    assert.ok(commands.length > 0, "hooks were written");
    const bridgeCommands = commands.filter((c) => c.includes("agent-bridge.mjs"));
    assert.ok(bridgeCommands.length > 0, "agent-bridge hook commands exist");
    for (const c of bridgeCommands) {
      assert.match(c, /\.agent-bridge\/runtime\/0\.7\.4\/cli\/agent-bridge\.mjs/, `the hook runs the workspace runtime CLI: ${c}`);
    }
    assert.ok(!commands.includes(staleCommand), "the stale home-CLI command is removed");
    assert.ok(commands.some((c) => /session-start/.test(c) && /0\.7\.4/.test(c)), "SessionStart runs the workspace runtime CLI");
    assert.ok(commands.some((c) => /journal-hook/.test(c) && /0\.7\.4/.test(c)), "journal hooks run the workspace runtime CLI");
    // And doctor now passes the hooks check.
    const r = runCli(ws, env, ["doctor", "--json"]);
    const hooksCheck = JSON.parse(r.out).checks.find((c: any) => c.name === "hooks-runtime");
    assert.strictEqual(hooksCheck.status, "OK", hooksCheck.detail);
  });

  it("init writes the workspace runtime CLI into the hook file by default (#119 reverses #111)", () => {
    const { ws, env } = makeWs();
    const r = runCli(ws, env, ["init", ws, "--hosts", "claude-code"]);
    assert.strictEqual(r.code, 0, `init exited ${r.code}: ${r.out}`);
    const commands = hookCommands(path.join(ws, HOOK_FILE));
    assert.ok(commands.length > 0, "hooks were written");
    for (const c of commands.filter((x) => x.includes("agent-bridge.mjs"))) {
      assert.match(c, /\.agent-bridge\/runtime\/0\.7\.4\/cli\/agent-bridge\.mjs/, `init writes the workspace runtime CLI by default: ${c}`);
    }
  });

  // #119 follow-up (2026-11-01): the checker and the writer share ONE
  // predicate (server/src/hook-command.ts, isAgentBridgeHookCommand). The
  // drift it fixes, found running the 0.7.7 candidate live: `doctor --fix`
  // added the correct runtime hook but LEFT a quoted stale one
  // (node "$HOME/.agent-bridge/cli/agent-bridge.mjs" session-start) next to
  // it — the old writer's regex could not cross the quote — while doctor
  // kept FAILing hooks-runtime on it.
  it("doctor --fix replaces a QUOTED $HOME stale hook and an unquoted ~ one, leaving exactly one runtime SessionStart hook", () => {
    const { ws, env } = makeWs();
    const quotedStale = 'node "$HOME/.agent-bridge/cli/agent-bridge.mjs" session-start';
    const tildeStale = "node ~/.agent-bridge/cli/agent-bridge.mjs session-start";
    const ledger = "node ./tools/ledger-hook.mjs --event SessionStart";
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, HOOK_FILE),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: quotedStale, timeout: 10 }] },
            { hooks: [{ type: "command", command: tildeStale, timeout: 10 }] },
            { hooks: [{ type: "command", command: ledger, timeout: 10 }] },
          ],
        },
      }),
    );
    // The checker recognises both stale forms (they FAIL before the fix).
    const before = runCli(ws, env, ["doctor", "--json"]);
    const beforeCheck = JSON.parse(before.out).checks.find((c: any) => c.name === "hooks-runtime");
    assert.strictEqual(beforeCheck.status, "FAIL", `the quoted and ~ stale hooks FAIL: ${beforeCheck.detail}`);
    assert.match(beforeCheck.detail, /session-start/, "the quoted stale command is named");

    runCli(ws, env, ["doctor", "--fix"]);
    const commands = hookCommands(path.join(ws, HOOK_FILE));
    assert.ok(!commands.includes(quotedStale), `the quoted $HOME stale command is removed, got ${JSON.stringify(commands)}`);
    assert.ok(!commands.includes(tildeStale), "the unquoted ~ stale command is removed");
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, HOOK_FILE), "utf8"));
    const sessionStart = (cfg.hooks.SessionStart ?? []).flatMap((g: any) => g.hooks ?? []).map((h: any) => h.command);
    const bridge = sessionStart.filter((c: string) => c.includes("agent-bridge.mjs"));
    assert.strictEqual(bridge.length, 1, `exactly one SessionStart bridge hook, got ${JSON.stringify(bridge)}`);
    assert.match(bridge[0], /\.agent-bridge\/runtime\/0\.7\.4\/cli\/agent-bridge\.mjs session-start$/, `it is the workspace runtime command: ${bridge[0]}`);
    assert.ok(commands.includes(ledger), "the ledger hook (not ours) is untouched");
    // And doctor now passes the hooks check on the repaired file.
    const r = runCli(ws, env, ["doctor", "--json"]);
    const hooksCheck = JSON.parse(r.out).checks.find((c: any) => c.name === "hooks-runtime");
    assert.strictEqual(hooksCheck.status, "OK", hooksCheck.detail);
  });

  it("init --no-hooks leaves the hook file untouched", () => {
    const { ws, env } = makeWs();
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    const before = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo host-own", timeout: 5 }] }] } }, null, 2);
    fs.writeFileSync(path.join(ws, HOOK_FILE), before);
    const r = runCli(ws, env, ["init", ws, "--hosts", "claude-code", "--no-hooks"]);
    assert.strictEqual(r.code, 0, `init exited ${r.code}: ${r.out}`);
    assert.strictEqual(fs.readFileSync(path.join(ws, HOOK_FILE), "utf8"), before, "--no-hooks leaves the hook file byte-identical");
    assert.match(r.out, /hooks: unchanged \(--no-hooks given/);
  });
});
