import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { codexCliPath, ensureCodexMcpConfigured, type CodexCommandRunner } from "../server/src/codex-mcp.js";
import { checkCodexMcpConfig, checkCodexMcpConfigs, checkMcpConfigs, runDoctorFix } from "../server/src/doctor.js";
import { loadRegistry } from "../server/src/hosts.js";
import { validatePolicy } from "../server/src/policy.js";
import { mkdtemp } from "./helpers/temp-dir.js";
import { seedRuntime } from "./helpers/seed-runtime.js";

type Entry = {
  name: string;
  enabled: boolean;
  transport: { type: string; command: string; args: string[]; env?: Record<string, string> | null };
};

function fakeCodex(initial?: Entry) {
  let current = initial;
  const calls: string[][] = [];
  const run = (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] !== "mcp") throw new Error(`unexpected command ${args.join(" ")}`);
    if (args[1] === "get") {
      if (!current || current.name !== args[2]) {
        throw Object.assign(new Error("Error: No MCP server named 'agent-bridge' found."), { status: 1 });
      }
      return JSON.stringify(current);
    }
    if (args[1] === "remove") {
      current = undefined;
      return "Removed MCP server 'agent-bridge'.";
    }
    if (args[1] === "add") {
      const separator = args.indexOf("--");
      assert.ok(separator > 2);
      const env: Record<string, string> = {};
      for (let i = 3; i < separator; i++) {
        if (args[i] === "--env") {
          const [key, ...value] = args[++i].split("=");
          env[key] = value.join("=");
        }
      }
      current = {
        name: args[2],
        enabled: true,
        transport: { type: "stdio", command: args[separator + 1], args: args.slice(separator + 2), env },
      };
      return "Added MCP server 'agent-bridge'.";
    }
    throw new Error(`unexpected MCP command ${args.join(" ")}`);
  };
  return { run, calls, get current() { return current; } };
}

const workspace = path.resolve("/tmp/codex-mcp-workspace");
const front = path.join(workspace, ".agent-bridge/runtime/0.7.9/server/build/front.js");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliEntrypoint = path.join(repoRoot, "cli", "agent-bridge.mjs");

describe("Codex native MCP registration", () => {
  it("resolves the configured CLI path without a shell", () => {
    assert.equal(codexCliPath("~/.local/bin/codex", { HOME: "/tmp/home" }), "/tmp/home/.local/bin/codex");
    assert.equal(codexCliPath(undefined, { HOME: "/tmp/home" }), "codex");
  });

  it("adds an explicit workspace-bound server through Codex's own CLI", () => {
    const cli = fakeCodex();
    const result = ensureCodexMcpConfigured({
      cli: "/opt/codex",
      workspace,
      serverScript: front,
      run: cli.run,
    });
    assert.equal(result, "added");
    assert.deepEqual(cli.calls.map((call) => call.slice(0, 3)), [
      ["mcp", "get", "agent-bridge"],
      ["mcp", "add", "agent-bridge"],
      ["mcp", "get", "agent-bridge"],
    ]);
    assert.deepEqual(cli.current?.transport, {
      type: "stdio",
      command: "node",
      args: [front, "--workspace", workspace, "--front-workspace", workspace],
      env: { AGENT_BRIDGE_NAME: "codex" },
    });
  });

  it("leaves an exact registration unchanged", () => {
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [front, "--workspace", workspace, "--front-workspace", workspace],
        env: { AGENT_BRIDGE_NAME: "codex" },
      },
    });
    assert.equal(ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run: cli.run }), "unchanged");
    assert.equal(cli.calls.length, 1);
  });

  it("updates only a bridge-owned entry already bound to this workspace", () => {
    const oldFront = path.join(workspace, ".agent-bridge/runtime/0.7.8/server/build/front.js");
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [oldFront, "--workspace", workspace, "--front-workspace", workspace],
      },
    });
    assert.equal(ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run: cli.run }), "updated");
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get", "remove", "add", "get"]);
    assert.equal(cli.current?.transport.args[0], front);
  });

  it("refuses to redirect a Codex registration owned by another workspace", () => {
    const other = path.resolve("/tmp/other-workspace");
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [path.join(other, ".agent-bridge/runtime/0.7.9/server/build/front.js"), "--workspace", other, "--front-workspace", other],
      },
    });
    assert.throws(() => ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run: cli.run }), /already targets another workspace/);
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get"]);
  });

  it("refuses to refresh a same-workspace registration with extra custom arguments", () => {
    const oldFront = path.join(workspace, ".agent-bridge/runtime/0.7.8/server/build/front.js");
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [oldFront, "--workspace", workspace, "--front-workspace", workspace, "--approval-policy", "never"],
      },
    });
    assert.throws(
      () => ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run: cli.run }),
      /already targets another workspace or is not an agent-bridge entry/,
    );
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get"]);
    assert.ok(cli.current?.transport.args.includes("--approval-policy"), "the existing entry is left unchanged");
  });

  it("restores the prior same-workspace entry if refresh fails after removal", () => {
    const oldFront = path.join(workspace, ".agent-bridge/runtime/0.7.8/server/build/front.js");
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [oldFront, "--workspace", workspace, "--front-workspace", workspace],
      },
    });
    const run = (_command: string, args: string[]) => {
      if (args[1] === "add" && args.includes(front)) throw new Error("simulated add failure");
      return cli.run(_command, args);
    };
    assert.throws(
      () => ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run }),
      /previous entry restored/,
    );
    assert.equal(cli.current?.transport.args[0], oldFront);
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get", "remove", "add"]);
  });

  it("rejects a server script outside the workspace runtime", () => {
    const cli = fakeCodex();
    assert.throws(
      () => ensureCodexMcpConfigured({
        cli: "/opt/codex",
        workspace,
        serverScript: "/tmp/unrelated/front.js",
        run: cli.run,
      }),
      /must be inside .*runtime/,
    );
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get"]);
  });

  it("does not discard custom Codex server environment during a refresh", () => {
    const oldFront = path.join(workspace, ".agent-bridge/runtime/0.7.8/server/build/front.js");
    const cli = fakeCodex({
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [oldFront, "--workspace", workspace, "--front-workspace", workspace],
        env: { AGENT_BRIDGE_NAME: "codex", API_TOKEN: "test-only" },
      },
    });
    assert.throws(
      () => ensureCodexMcpConfigured({ cli: "/opt/codex", workspace, serverScript: front, run: cli.run }),
      /custom environment settings \(API_TOKEN\)/,
    );
    assert.deepEqual(cli.calls.map((call) => call[1]), ["get"]);
  });

  it("doctor validates the native registration and reports an unregistered Codex host", () => {
    const ws = mkdtemp("ab-codex-doctor-");
    const version = seedRuntime(ws);
    const script = path.join(ws, ".agent-bridge", "runtime", version, "server", "build", "index.js");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: ["codex"] }));
    const host = { ...loadRegistry().hosts.find((entry) => entry.id === "codex")!, cliPath: "/test/codex" };
    const server = {
      name: "agent-bridge",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: [script, "--workspace", ws, "--front-workspace", ws],
        env: { AGENT_BRIDGE_NAME: "codex" },
      },
    };
    const valid: CodexCommandRunner = () => JSON.stringify(server);
    assert.equal(checkCodexMcpConfig(ws, host, { HOME: "/tmp" }, valid).status, "OK");
    assert.equal(checkMcpConfigs(ws, undefined).status, "OK", "Codex-only workspaces do not need a workspace JSON file");
    assert.equal(checkCodexMcpConfigs(ws, undefined, { HOME: "/tmp" }, valid)?.status, "OK");

    const missing: CodexCommandRunner = () => {
      throw Object.assign(new Error("Error: No MCP server named 'agent-bridge' found."), { status: 1 });
    };
    assert.equal(checkCodexMcpConfig(ws, host, { HOME: "/tmp" }, missing).status, "WARN");

    const otherWorkspace = path.resolve("/tmp/another-codex-workspace");
    const foreign: CodexCommandRunner = () => JSON.stringify({
      ...server,
      transport: {
        ...server.transport,
        args: [path.join(otherWorkspace, ".agent-bridge/runtime/0.7.9/server/build/front.js"), "--workspace", otherWorkspace, "--front-workspace", otherWorkspace],
      },
    });
    assert.equal(checkCodexMcpConfig(ws, host, { HOME: "/tmp" }, foreign).status, "FAIL");
  });

  it("accepts a pathless user-scoped Codex host in workspace policy", () => {
    const result = validatePolicy({
      hosts: [{
        id: "codex",
        displayName: "OpenAI Codex",
        match: { clientNames: ["Codex"] },
        defaultSeat: "codex",
        api: "mcp-only",
        cliPath: "/test/codex",
        mcpConfig: { scope: "user", format: "codex-cli", serverName: "agent-bridge" },
      }],
    });
    assert.equal((result.hosts as any[])[0].mcpConfig.path, undefined);
    assert.throws(() => validatePolicy({
      hosts: [{
        id: "bad",
        displayName: "Bad",
        match: {},
        defaultSeat: "bad",
        api: "mcp-only",
        mcpConfig: { scope: "workspace", format: "codex-cli" },
      }],
    }), /mcpConfig.path for workspace scope/);
  });

  it("doctor --fix delegates recorded user-scoped hosts without treating them as files", () => {
    const ws = mkdtemp("ab-codex-doctor-fix-");
    seedRuntime(ws);
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: ["codex"] }));
    const result = runDoctorFix(ws, {
      root: repoRoot,
      entryFor: () => { throw new Error("user-scoped Codex must not use a workspace JSON writer"); },
      ensureUserMcp: (host) => {
        assert.equal(host.id, "codex");
        return "updated";
      },
      ensureGitignore: () => false,
    });
    assert.ok(result.repairs.some((repair) => repair.includes("Codex user MCP") && repair.includes("updated")));
    assert.deepEqual(result.warns, []);
  });

  it("init registers Codex through its CLI and writes no workspace Codex JSON", { skip: process.platform === "win32" }, () => {
    const ws = mkdtemp("ab-codex-init-");
    seedRuntime(ws);
    const fakeCli = path.join(repoRoot, "test", "fixtures", "fake-codex-cli.mjs");
    const codexState = path.join(ws, "fake-codex-state.json");
    const executable = path.join(ws, "fake-codex");
    const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(executable, "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(fakeCli) + " \"$@\"\n");
    fs.chmodSync(executable, 0o755);
    const codex = loadRegistry().hosts.find((entry) => entry.id === "codex")!;
    const policy = {
      hosts: [{
        ...codex,
        cliPath: executable,
      }],
    };
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy, null, 2));

    const output = execFileSync(process.execPath, [cliEntrypoint, "init", ws, "--hosts", "codex"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: ws,
        AGENT_BRIDGE_HOME: repoRoot,
        AB_FAKE_CODEX_STATE: codexState,
      },
    });
    const state = JSON.parse(fs.readFileSync(codexState, "utf8"));
    const entry = state["agent-bridge"];
    assert.match(output, /Codex user MCP \(global\).*agent "codex"/);
    assert.deepEqual(entry.transport.args.slice(1), ["--workspace", ws, "--front-workspace", ws]);
    assert.ok(entry.transport.args[0].startsWith(path.join(ws, ".agent-bridge", "runtime") + path.sep));
    assert.deepEqual(entry.transport.env, { AGENT_BRIDGE_NAME: "codex" });
    assert.ok(!fs.existsSync(path.join(ws, ".mcp.json")), "Codex must not be written as Claude workspace JSON");
    assert.ok(!fs.existsSync(path.join(ws, ".codex", "config.toml")), "bridge must not edit Codex TOML directly");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "init.json"), "utf8")).hosts, ["codex"]);

    const repeated = execFileSync(process.execPath, [cliEntrypoint, "init", ws], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: ws,
        AGENT_BRIDGE_HOME: repoRoot,
        AB_FAKE_CODEX_STATE: codexState,
      },
    });
    assert.match(repeated, /user-scoped MCP registration unchanged/);
  });
});
