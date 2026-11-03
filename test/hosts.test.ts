// Host adapters (part R, v0.6.0): the bridge has no agent hard-coded. Every
// host — Claude Code, Zoo, IBM Bob, VS Code native, a fork nobody has seen —
// comes from hosts/registry.json merged with workspace policy `hosts`, and a
// new one needs only a registry or policy entry, never a code change.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { seedRuntime } from "./helpers/seed-runtime.js";
import {
  loadRegistry,
  mergeHosts,
  hostById,
  matchHost,
  toolsList,
  mcpConfigFor,
  detectInstalledHosts,
  DEFAULT_HOST_IDS,
} from "../server/src/hosts.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const tmp = (p: string) => mkdtemp(p);

describe("host registry (part R)", () => {
  it("ships evidence-backed entries for Claude Code, Zoo, Roo, IBM Bob, Codex and VS Code", () => {
    const reg = loadRegistry();
    for (const id of ["claude-code", "zoo", "roo", "ibm-bob", "vscode", "codex"]) {
      const h = hostById(reg, id);
      assert.ok(h, `registry has ${id}`);
      assert.ok(h!.source, `${id} cites its vendor evidence`);
    }
    const claude = hostById(reg, "claude-code")!;
    assert.strictEqual(claude.api, "claude-code-hooks");
    assert.deepStrictEqual(claude.match.clientNames, ["Claude Code", "claude-code"]);
    assert.strictEqual(claude.hooksPath, ".claude/settings.json");
    assert.strictEqual(claude.mcpConfig.path, ".mcp.json");
    assert.strictEqual(claude.mcpConfig.format, "claude");
    const zoo = hostById(reg, "zoo")!;
    assert.strictEqual(zoo.api, "roo-family");
    assert.ok(zoo.match.extensionIds!.includes("zoocodeorganization.zoo-code"));
    assert.strictEqual(zoo.mcpConfig.path, ".roo/mcp.json");
    assert.strictEqual(zoo.mcpConfig.format, "roo");
    assert.strictEqual(zoo.mcpConfig.alwaysAllowKey, "alwaysAllow");
    const bob = hostById(reg, "ibm-bob")!;
    assert.strictEqual(bob.mcpConfig.path, ".bob/mcp.json");
    assert.strictEqual(bob.mcpConfig.format, "bob");
    const vscode = hostById(reg, "vscode")!;
    assert.strictEqual(vscode.mcpConfig.path, ".vscode/mcp.json");
    assert.strictEqual(vscode.mcpConfig.format, "vscode");
    const codex = hostById(reg, "codex")!;
    assert.strictEqual(codex.api, "mcp-only");
    assert.strictEqual(codex.mcpConfig.scope, "user");
    assert.strictEqual(codex.mcpConfig.path, undefined);
    assert.strictEqual(codex.mcpConfig.format, "codex-cli");
    assert.strictEqual(codex.mcpConfig.serverName, "agent-bridge");
  });

  it("policy `hosts` entries merge over the registry and need no code change", () => {
    const reg = loadRegistry();
    const testfork = {
      id: "testfork",
      displayName: "Test Fork",
      match: { extensionIds: ["acme.testfork"] },
      defaultSeat: "testfork",
      api: "roo-family",
      mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    };
    const merged = mergeHosts(reg, [testfork as any]);
    assert.strictEqual(hostById(merged, "testfork")!.defaultSeat, "testfork");
    // registry entries survive the merge
    assert.ok(hostById(merged, "claude-code"));
  });

  it("matches a host by extension id and by client name", () => {
    const reg = loadRegistry();
    assert.strictEqual(matchHost(reg, { extensionId: "zoocodeorganization.zoo-code" })?.id, "zoo");
    assert.strictEqual(matchHost(reg, { clientName: "Claude Code" })?.id, "claude-code");
    assert.strictEqual(matchHost(reg, { extensionId: "acme.testfork" }), undefined, "unknown fork matches nothing");
  });

  it("defines the tool list once: shared list == doctor's BRIDGE_TOOLS", async () => {
    const doctor = await import("../server/src/doctor.js");
    assert.deepStrictEqual([...toolsList()].sort(), [...doctor.BRIDGE_TOOLS].sort());
  });

  it("mcpConfigFor writes workspace formats and rejects native user-scoped Codex", () => {
    const reg = loadRegistry();
    const server = "/srv/index.js";
    const tools = toolsList();
    const claude = mcpConfigFor(hostById(reg, "claude-code")!, { server, tools });
    assert.deepStrictEqual(claude.mutate.mcpServers, { "agent-bridge": { command: "node", args: [server] } });
    const zoo = mcpConfigFor(hostById(reg, "zoo")!, { server, tools });
    assert.deepStrictEqual(zoo.mutate.mcpServers, {
      "agent-bridge": { command: "node", args: [server, "--workspace", "${workspaceFolder}"], timeout: 3600, alwaysAllow: tools },
    });
    const bob = mcpConfigFor(hostById(reg, "ibm-bob")!, { server, tools });
    assert.ok(bob.mutate.mcpServers["agent-bridge"].alwaysAllow);
    const vscode = mcpConfigFor(hostById(reg, "vscode")!, { server, tools });
    assert.deepStrictEqual(vscode.mutate.servers, { "agent-bridge": { command: "node", args: [server, "--workspace", "${workspaceFolder}"] } });
    assert.throws(() => mcpConfigFor(hostById(reg, "codex")!, { server, tools }), /user-scoped MCP configuration/);
  });

  it("detects installed hosts from the workspace's MCP configs", () => {
    const ws = tmp("ab-hosts-det-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [] } } }));
    const reg = loadRegistry();
    const ids = detectInstalledHosts(reg, [ws]).map((h) => h.id);
    assert.ok(ids.includes("zoo"), `zoo detected from .roo/mcp.json, got ${ids}`);
    assert.ok(!ids.includes("codex"), "user-scoped Codex registration is not inferred from workspace JSON");
    const empty = detectInstalledHosts(reg, [tmp("ab-hosts-det2-")]);
    assert.deepStrictEqual(empty, []);
  });
});

describe("init --hosts (part R)", () => {
  it("writes each selected host's config from the registry, including .bob and .vscode", () => {
    const ws = tmp("ab-init-hosts-");
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code,zoo,ibm-bob,vscode"]);
    const read = (...p: string[]) => JSON.parse(fs.readFileSync(path.join(ws, ...p), "utf8"));
    assert.ok(read(".mcp.json").mcpServers["agent-bridge"]);
    assert.ok(read(".roo", "mcp.json").mcpServers["agent-bridge"].alwaysAllow);
    const bob = read(".bob", "mcp.json").mcpServers["agent-bridge"];
    assert.ok(bob.args.some((a: string) => a.includes("${workspaceFolder}")));
    const vscode = read(".vscode", "mcp.json").servers["agent-bridge"];
    assert.ok(vscode.args.some((a: string) => a.includes("${workspaceFolder}")));
    // legacy behaviour kept: claude-code + zoo with no --hosts
    const ws2 = tmp("ab-init-def-");
    seedRuntime(ws2);
    execFileSync(process.execPath, [cli, "init", ws2]);
    assert.ok(fs.existsSync(path.join(ws2, ".mcp.json")));
    assert.ok(fs.existsSync(path.join(ws2, ".roo", "mcp.json")));
    assert.ok(!fs.existsSync(path.join(ws2, ".bob", "mcp.json")), "bob only configured when selected");
  });

  it("init output lists seats from the registry, not hard-coded names", () => {
    const ws = tmp("ab-init-out-");
    seedRuntime(ws);
    const out = execFileSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code,zoo"], { encoding: "utf8" });
    assert.match(out, /Claude Code -> agent-bridge \(agent "claude"\)/);
    assert.match(out, /Zoo Code -> agent-bridge \(agent "zoo"\)/);
    // #119: hooks are armed by default now (the bridge is the actor).
    assert.match(out, /\.claude\/settings\.json\s+hooks armed \(Claude Code\)/);
    const wsBob = tmp("ab-init-out2-");
    seedRuntime(wsBob);
    const outBob = execFileSync(process.execPath, [cli, "init", wsBob, "--hosts", "ibm-bob"], { encoding: "utf8" });
    assert.match(outBob, /IBM Bob -> agent-bridge \(agent "bob"\)/, "output seats come from the registry");
    // v0.7.0 Task 3 (#31): Bob gained a hooksPath (.bob/settings.json), so
    // init arms its hooks too. A host genuinely without a hooksPath still
    // gets none (the CLI filters on hooksPath, not on the host id).
    assert.match(outBob, /hooks armed \(IBM Bob\)/, "Bob's hooks are armed too (v0.7.0 registry hooksPath)");
  });

  it("init picks up a policy-only host (testfork) with --hosts testfork", () => {
    const ws = tmp("ab-init-tf-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".agent-bridge", "policy.json"),
      JSON.stringify({
        workspace: "x",
        hosts: [
          {
            id: "testfork",
            displayName: "Test Fork",
            match: { extensionIds: ["acme.testfork"] },
            defaultSeat: "testfork",
            api: "roo-family",
            mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
          },
        ],
      })
    );
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "testfork"]);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".testfork", "mcp.json"), "utf8"));
    assert.ok(cfg.mcpServers["agent-bridge"].alwaysAllow.includes("send"));
  });

  it("init refuses an unknown host id", () => {
    const ws = tmp("ab-init-bad-");
    let failed = false;
    try {
      execFileSync(process.execPath, [cli, "init", ws, "--hosts", "nope"]);
    } catch {
      failed = true;
    }
    assert.ok(failed, "unknown host id is refused");
  });
});
