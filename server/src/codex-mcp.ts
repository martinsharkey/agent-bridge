/**
 * Native Codex MCP registration.
 *
 * Codex CLI stores MCP servers in its user config and manages them through
 * `codex mcp add/get/remove`; it does not consume the workspace `.mcp.json`
 * written for Claude Code. Keep all TOML editing in Codex's own CLI.
 */
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

export interface CodexMcpServer {
  name?: string;
  enabled?: boolean;
  transport?: {
    type?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string> | null;
    env_vars?: string[];
  };
}

export type CodexCommandRunner = (command: string, args: string[]) => string;

const runCodex: CodexCommandRunner = (command, args) =>
  execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });

function errorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const e = error as { message?: unknown; stderr?: unknown };
  const stderr = Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : String(e.stderr ?? "");
  return `${stderr} ${String(e.message ?? "")}`.trim();
}

/** Resolve a registry/policy cliPath without invoking a shell. */
export function codexCliPath(cliPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = cliPath?.trim() || "codex";
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  return configured.replace(/^~(?=$|[\\/])/, home);
}

/** Read one server through Codex's supported CLI; an absent name is not an error. */
export function getCodexMcpServer(
  cli: string,
  name = "agent-bridge",
  run: CodexCommandRunner = runCodex,
): CodexMcpServer | undefined {
  try {
    const raw = run(cli, ["mcp", "get", name, "--json"]);
    return JSON.parse(raw) as CodexMcpServer;
  } catch (error) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`No MCP server named ['\"]${escaped}['\"] found`, "i").test(errorText(error))) return undefined;
    throw new Error(`cannot read Codex MCP server "${name}": ${errorText(error)}`);
  }
}

function serverArgs(server: CodexMcpServer | undefined): string[] {
  return Array.isArray(server?.transport?.args) ? server.transport.args.map(String) : [];
}

function serverEnvironment(server: CodexMcpServer | undefined): Record<string, string> {
  const env = server?.transport?.env;
  return env && typeof env === "object" && !Array.isArray(env) ? env : {};
}

export function isCodexMcpOwnedByWorkspace(server: CodexMcpServer, workspace: string): boolean {
  workspace = path.resolve(workspace);
  const args = serverArgs(server);
  const runtimeScript = args[0];
  const runtimeRoot = path.join(workspace, ".agent-bridge", "runtime") + path.sep;
  return server.transport?.type === "stdio" && server.transport.command === "node" &&
    args.length === 5 && path.isAbsolute(runtimeScript) && /[\\/](?:front|index)\.js$/.test(runtimeScript) &&
    path.resolve(runtimeScript).startsWith(runtimeRoot) &&
    args[1] === "--workspace" && args[2] === workspace &&
    args[3] === "--front-workspace" && args[4] === workspace;
}

export function codexMcpMatches(server: CodexMcpServer | undefined, serverScript: string, workspace: string, seat = "codex"): boolean {
  return server?.enabled !== false && server?.transport?.type === "stdio" &&
    server.transport.command === "node" &&
    serverEnvironment(server).AGENT_BRIDGE_NAME === seat &&
    JSON.stringify(serverArgs(server)) === JSON.stringify([
      serverScript,
      "--workspace", workspace,
      "--front-workspace", workspace,
    ]);
}

/**
 * Add or refresh the bridge server in Codex's user-level MCP config. Never
 * overwrite an unrelated server or redirect an entry owned by another
 * workspace. Codex currently exposes one global configuration per user.
 */
export function ensureCodexMcpConfigured(opts: {
  cli: string;
  workspace: string;
  serverScript: string;
  seat?: string;
  name?: string;
  run?: CodexCommandRunner;
}): "added" | "updated" | "unchanged" {
  const run = opts.run ?? runCodex;
  const name = opts.name ?? "agent-bridge";
  const seat = opts.seat ?? "codex";
  const workspace = path.resolve(opts.workspace);
  const serverScript = path.resolve(opts.serverScript);
  const current = getCodexMcpServer(opts.cli, name, run);

  const runtimeRoot = path.join(workspace, ".agent-bridge", "runtime") + path.sep;
  if (!serverScript.startsWith(runtimeRoot)) {
    throw new Error(`Codex MCP server script must be inside ${runtimeRoot}; refusing to register an external path`);
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(seat)) {
    throw new Error(`invalid Codex bridge seat "${seat}": use lowercase letters, digits and dashes (max 32)`);
  }
  if (codexMcpMatches(current, serverScript, workspace, seat)) return "unchanged";
  if (current && !isCodexMcpOwnedByWorkspace(current, workspace)) {
    throw new Error(`Codex MCP server "${name}" already targets another workspace or is not an agent-bridge entry; refusing to replace it`);
  }
  if (current) {
    const extraEnv = Object.keys(serverEnvironment(current)).filter((key) => key !== "AGENT_BRIDGE_NAME");
    const envVars = current.transport?.env_vars ?? [];
    if (extraEnv.length > 0 || envVars.length > 0) {
      throw new Error(`Codex MCP server "${name}" has custom environment settings (${[...extraEnv, ...envVars].join(", ")}); refusing to discard them during refresh`);
    }
  }

  if (current) run(opts.cli, ["mcp", "remove", name]);
  try {
    run(opts.cli, [
      "mcp", "add", name, "--env", "AGENT_BRIDGE_NAME=" + seat, "--", "node", serverScript,
      "--workspace", workspace,
      "--front-workspace", workspace,
    ]);
  } catch (error) {
    // A failed refresh should not strand a workspace without its previous
    // bridge command. This rollback only restores the command and args that
    // this function has verified are already bridge-owned by this workspace.
    if (current) {
      try {
        const oldEnv = Object.entries(serverEnvironment(current)).flatMap(([key, value]) => ["--env", key + "=" + value]);
        run(opts.cli, ["mcp", "add", name, ...oldEnv, "--", current.transport?.command ?? "node", ...serverArgs(current)]);
      } catch (restoreError) {
        throw new Error(`Codex MCP update failed and the previous entry could not be restored: ${errorText(restoreError)} (update error: ${errorText(error)})`);
      }
    }
    throw new Error(`Codex MCP update failed${current ? "; previous entry restored" : ""}: ${errorText(error)}`);
  }

  const installed = getCodexMcpServer(opts.cli, name, run);
  if (!codexMcpMatches(installed, serverScript, workspace, seat)) {
    throw new Error(`Codex did not retain the expected MCP configuration for "${name}"`);
  }
  return current ? "updated" : "added";
}
