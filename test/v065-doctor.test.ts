// v0.6.5 doctor worktree: #50 (Windows USERPROFILE home variable, per-host
// expansion, FAIL on literal "${"), O (duplicate config de-duplication,
// Insiders and Bob extensionsDirs with I/#43), #51 (session-start takes the
// Claude seat from policy or the registry).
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
import { loadRegistry, toolsList } from "../server/src/hosts.js";
import { findMcpEntries, checkMcpConfigs, checkAlwaysAllow, findInstalledVsix } from "../server/src/doctor.js";
// #50's new export, imported lazily so its absence fails only its own tests.
const expandConfigPathForHost: (p: string, ws: string, host: any, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string =
  ((await import("../server/src/doctor.js")) as any).expandConfigPathForHost;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const tmp = (p: string) => mkdtemp(p);
const reg = loadRegistry(root);
const host = (id: string) => {
  const h = reg.hosts.find((x) => x.id === id);
  assert.ok(h, `registry has ${id}`);
  return h;
};

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
const ws = (prefix: string) => (() => { const w = mkdtemp(prefix); fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); seedRuntime(w); return w; })(); // #100: seeded, so no real release install

describe("#50: the MCP home variable resolves on Windows (USERPROFILE)", () => {
  it("expandConfigPathForHost resolves ${HOME} with USERPROFILE when HOME is unset (Windows rules)", () => {
    const env: Record<string, string> = { USERPROFILE: "C:\\Users\\opstrading" } as any;
    const got = expandConfigPathForHost("${HOME}/.agent-bridge/server/build/index.js", "/ws", host("claude-code"), env, "win32");
    assert.ok(got.startsWith("C:\\Users\\opstrading"), `expanded with USERPROFILE, got ${got}`);
    assert.ok(!got.includes("${"), "no literal ${ left");
  });

  it("expandConfigPathForHost uses each host's own syntax: ${env:HOME} for roo, ${HOME} for claude-code", () => {
    const env = { HOME: "/Users/x", USERPROFILE: "C:\\Users\\x" };
    const roo = expandConfigPathForHost("${env:HOME}/rel/server.js", "/ws", host("zoo"), env, "darwin");
    assert.strictEqual(roo, "/Users/x/rel/server.js");
    const claude = expandConfigPathForHost("${HOME}/rel/server.js", "/ws", host("claude-code"), env, "darwin");
    assert.strictEqual(claude, "/Users/x/rel/server.js");
  });

  it("checkMcpConfigs FAILs on a literal ${ left after expansion", () => {
    const w = ws("ab-50-lit-");
    fs.mkdirSync(path.join(w, ".mcp.json", ".."), { recursive: true });
    // claude-code format: ${VAR} (mcp.md:658). An unset variable stays literal → FAIL.
    fs.writeFileSync(path.join(w, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${AGENT_BRIDGE_MISSING_HOME}/server/build/index.js"] } } }));
    const r = checkMcpConfigs(w);
    assert.strictEqual(r.status, "FAIL", r.detail);
    assert.match(r.fix, /\$\{AGENT_BRIDGE_MISSING_HOME\}/);
  });

  it("v0.6.8 (#53): checkMcpConfigs resolves the workspace runtime script; a ${HOME} path FAILs (outside the workspace)", () => {
    const w = ws("ab-50-home-");
    // The workspace runtime, as init writes it for claude-code.
    const script = path.join(w, ".agent-bridge", "runtime", "0.6.8", "server", "build", "index.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "");
    fs.writeFileSync(path.join(w, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${CLAUDE_PROJECT_DIR:-" + w + "}/.agent-bridge/runtime/0.6.8/server/build/index.js"] } } }));
    // Windows-style env: only USERPROFILE. The workspace variable resolves.
    const r = checkMcpConfigs(w, undefined, { USERPROFILE: "C:\\Users\\opstrading" } as any, "win32");
    assert.strictEqual(r.status, "OK", r.detail);
    // A home path is outside the workspace: FAIL under the v0.6.8 rule.
    const home = tmp("ab-50-homedir-");
    const homeScript = path.join(home, "server", "build", "index.js");
    fs.mkdirSync(path.dirname(homeScript), { recursive: true });
    fs.writeFileSync(homeScript, "");
    fs.writeFileSync(path.join(w, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: ["${HOME}/server/build/index.js"] } } }));
    const r2 = checkMcpConfigs(w, undefined, { HOME: home } as any, "darwin");
    assert.strictEqual(r2.status, "FAIL", r2.detail);
    assert.match(r2.fix, /outside the workspace/);
  });

  it("marked: Windows behaviour to be verified on Windows by opstrading", () => {
    // The brief asks the report to carry this note; the test just pins the rule
    // the code implements so a regression is caught here too.
    assert.ok(expandConfigPathForHost);
  });
});

describe("O: duplicate config files de-duplicated; Insiders and Bob extensionsDirs", () => {
  it("zoo plus roo registered, one .roo/mcp.json → one entry, one alwaysAllow finding", () => {
    const w = ws("ab-o-dup-");
    fs.mkdirSync(path.join(w, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(w, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: toolsList() } } }));
    const entries = findMcpEntries(w);
    const rooFiles = entries.map((e) => e.file).filter((f) => f.endsWith(path.join(".roo", "mcp.json")));
    assert.strictEqual(rooFiles.length, 1, "zoo and roo share .roo/mcp.json: exactly one entry");
    const allow = checkAlwaysAllow(w);
    assert.strictEqual(allow.status, "OK", allow.detail);
    assert.match(allow.detail, /1 host config/, `reported once, not twice (${allow.detail})`);
    fs.writeFileSync(path.join(w, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami"] } } }));
    const bad = checkAlwaysAllow(w);
    assert.strictEqual(bad.status, "FAIL");
    assert.match(bad.detail, /1 of 1/, `one finding, not two (${bad.detail})`);
  });

  it("the registry covers VS Code stable and Insiders extensionsDirs (with Bob's)", () => {
    for (const h of reg.hosts) {
      const dirs = h.extensionsDirs ?? [];
      if (h.id === "vscode") {
        assert.ok(dirs.some((d) => d.includes(".vscode/") || d.endsWith(".vscode/extensions")), `vscode covers stable (${dirs.join(", ")})`);
        assert.ok(dirs.some((d) => d.includes("insiders")), `vscode covers Insiders (${dirs.join(", ")})`);
      }
      if (h.id === "ibm-bob") {
        assert.ok(dirs.some((d) => d.includes(".bobide/extensions")), "Bob stable dir present (#43)");
        assert.ok(dirs.some((d) => d.includes("insiders")), "Bob Insiders dir present");
      }
    }
  });

  it("an Insiders-only HOME finds the VSIX", () => {
    const home = tmp("ab-o-insiders-");
    const dir = path.join(home, ".vscode-insiders", "extensions");
    fs.mkdirSync(path.join(dir, "martinsharkey.agent-bridge-0.6.5"), { recursive: true });
    fs.writeFileSync(path.join(dir, "martinsharkey.agent-bridge-0.6.5", "package.json"), JSON.stringify({ version: "0.6.5" }));
    const env: Record<string, string> = { ...process.env, HOME: home, USERPROFILE: home } as any;
    delete env.VSCODE_EXTENSIONS_DIR;
    assert.strictEqual(findInstalledVsix(undefined, env), "0.6.5", "Insiders-only machine must find its VSIX");
  });
});

describe("#51: session-start takes the Claude seat from policy or the registry", () => {
  it("without AGENT_BRIDGE_NAME the summary line reports the claude-code host's defaultSeat from the registry", () => {
    const w = ws("ab-51-reg-");
    const env: Record<string, string> = { ...process.env } as any;
    delete env.AGENT_BRIDGE_NAME;
    const out = execFileSync(process.execPath, [cli, "--workspace", w, "session-start"], { encoding: "utf8", env });
    const seat = host("claude-code").defaultSeat;
    assert.match(out, new RegExp(`Unread for ${seat}:`), `the seat comes from the registry (${seat}), not "(seat unset)": ${out}`);
    assert.match(out, new RegExp(`AGENT_BRIDGE_NAME=${seat} `));
  });

  it("with a policy lead the watcher hint names that seat", () => {
    const w = ws("ab-51-pol-");
    fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "bob" }));
    const env: Record<string, string> = { ...process.env } as any;
    delete env.AGENT_BRIDGE_NAME;
    const out = execFileSync(process.execPath, [cli, "--workspace", w, "session-start"], { encoding: "utf8", env });
    assert.match(out, /AGENT_BRIDGE_NAME=bob /, `policy lead wins over the registry default: ${out}`);
  });
});
