/**
 * mcp-agent-bridge/src/hosts.ts
 *
 * Host adapters (part R, v0.6.0): which agents can use the bridge, decided by
 * data, not code. One registry file shipped with the bridge
 * (hosts/registry.json) plus optional workspace overrides in
 * `.agent-bridge/policy.json` under `hosts: [...]`. Adding a compatible agent
 * needs only a registry or policy entry — never a change here.
 *
 * An entry says how to recognise the host (`match`, by extension id or MCP
 * client name), which seat it takes by default (`defaultSeat`), how it talks
 * to the bridge (`api`):
 *   - "roo-family": an editor extension exporting the Zoo/Roo task API
 *     (startNewTask/sendMessage/events) — the doorbell can wake it;
 *   - "claude-code-hooks": woken through its hooks (SessionStart/Stop);
 *   - "mcp-only": an MCP client that can run the stdio server; it can send
 *     and receive, but nothing can wake it from outside.
 *   - "bob-api": an editor extension exporting setChatContent/startTask
 *     (IBM Bob IDE); the doorbell wakes it through extension/bob-wake.js using
 *     the entry's `wake` settings.
 * and how its MCP config is written (`mcpConfig`: workspace JSON or native
 * user-scoped client registration). Formats are grounded in vendored vendor
 * docs (see each entry's `source`).
 *
 * The tool list lives here too, once: the server registers exactly these
 * tools, the extension repairs them in hosts that expose alwaysAllow, and init
 * writes them into workspace configs that support that key.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** The bridge's tools, defined once and read by server, extension and CLI. */
export const BRIDGE_TOOLS: readonly string[] = [
  "whoami",
  "discover",
  "send",
  "read_inbox",
  "wait_for_messages",
  "ask",
  "reply",
  "cancel",
  "list_agents",
  "transcript",
  // v0.7.0 stage 1 (issue #31): the journal tools. A tool joins this list
  // when it is REGISTERED (the end-to-end test deep-equals the server's tool
  // list against this one): note in Task 2, resume in Task 5, recall in
  // stage 2 (its runtime needs the owner's approval first).
  "note",
  "resume",
  // v0.7.1 #86/#88: the lead requests an update check, and reloads a seat's
  // window, over the bridge (lead or human seat only, audited).
  "reload",
  "update_check",
  // v0.7.3 #86: the plain per-machine status report over the bridge.
  "status",
  // v0.6.6: the lead decides a worker's pending approval (hash-guarded).
  "decide",
  // #59: interrupt a worker and control its queue.
  "interrupt",
  "queue",
  "queue_drop",
  "queue_reorder",
  "lookup_integration",
];

/** The tool list as a mutable array (callers must not mutate the shared one). */
export function toolsList(): string[] {
  return [...BRIDGE_TOOLS];
}

export type HostApi = "roo-family" | "claude-code-hooks" | "mcp-only" | "bob-api";

export interface McpConfigSpec {
  /** The config's scope. Omitted means a workspace-local config. */
  scope?: "workspace" | "user";
  /** Workspace-relative path; user-scoped Codex MCP config has no workspace file. */
  path?: string;
  /** JSON formats are workspace-scoped; Codex's own CLI manages user TOML. */
  format: "roo" | "claude" | "vscode" | "bob" | "codex-cli";
  /** The variable the host substitutes for the workspace folder, or null. */
  workspaceVar?: string | null;
  /** The variable the host substitutes for the home folder, or null. */
  homeVar?: string | null;
  /** Key inside a server entry that lists always-approved tools, or null. */
  alwaysAllowKey?: string | null;
  /** User-scoped Codex registration name, managed with `codex mcp add`. */
  serverName?: string;
}

export interface HostEntry {
  id: string;
  displayName: string;
  match: { extensionIds?: string[]; clientNames?: string[] };
  defaultSeat: string;
  api: HostApi;
  /** bob-api hosts: how the doorbell delivers a message (see extension/bob-wake.js). */
  wake?: {
    delivery: "current-chat" | "new-task" | "listener";
    fallback: "prefill" | "new-task";
    mode: string;
    focusCommand: string;
    logsDir: string;
    pollMs: number;
    quietMs: number;
    userIdleMs: number;
    confirmMs: number;
    focusSettleMs: number;
    /** How often the OS permission for the key press is re-checked. */
    permissionCheckMs: number;
    /** Where the owner grants it (macOS: the Accessibility settings pane URL). */
    permissionPane: string;
    /** listener delivery: the mode and opening prompt that start the agent's own listen loop. */
    listenerMode?: string;
    listenerPrompt?: string;
    /** How often the host's integration bundle is re-checked and repaired. */
    integrationCheckMs?: number;
  };
  /** Settings file holding the host's hooks (claude-code-hooks api), workspace-relative. */
  hooksPath?: string;
  /**
   * Folders this host installs user extensions into, `~`-relative (expanded
   * with os.homedir()); doctor's VSIX lookup searches every one (#43).
   */
  extensionsDirs?: string[];
  mcpConfig: McpConfigSpec;
  /** Optional native client CLI location; `~` is resolved using the current user's home. */
  cliPath?: string;
  /** Where the entry's facts came from (vendored docs / observation). */
  source?: string;
}

export interface Registry {
  hosts: HostEntry[];
}

import { fileURLToPath } from "node:url";

/** The bridge install root that ships this module's compiled copy. */
function bridgeRootFromHere(): string {
  // build/hosts.js -> ../../ (repo root); src/hosts.ts -> ../../ too.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function registryFile(root: string): string {
  return path.join(root, "hosts", "registry.json");
}

/**
 * The shipped registry. `root` is either the bridge install root (holding
 * hosts/registry.json) or the extension directory (holding registry.json, the
 * copy `npm run setup` makes). Throws with a clear error if it is missing or
 * broken.
 */
export function loadRegistry(root: string = bridgeRootFromHere()): Registry {
  const file = fs.existsSync(registryFile(root))
    ? registryFile(root)
    : path.join(root, "registry.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Registry;
  if (!raw || !Array.isArray(raw.hosts)) throw new Error(`${file} must hold { "hosts": [...] }`);
  return raw;
}

/** Registry entries plus workspace policy entries (policy wins on id clash). */
export function mergeHosts(registry: Registry, policyHosts?: unknown): Registry {
  const extra = Array.isArray(policyHosts) ? (policyHosts as HostEntry[]) : [];
  const byId = new Map<string, HostEntry>();
  for (const h of registry.hosts) byId.set(h.id, h);
  for (const h of extra) {
    if (!h || typeof h !== "object" || typeof h.id !== "string") continue;
    byId.set(h.id, h);
  }
  return { hosts: [...byId.values()] };
}

export function hostById(reg: Registry, id: string): HostEntry | undefined {
  return reg.hosts.find((h) => h.id === id);
}

/** The registry entry for an installed extension id or an MCP client name. */
export function matchHost(reg: Registry, what: { extensionId?: string; clientName?: string }): HostEntry | undefined {
  for (const h of reg.hosts) {
    if (what.extensionId && (h.match.extensionIds ?? []).includes(what.extensionId)) return h;
    if (what.clientName && (h.match.clientNames ?? []).includes(what.clientName)) return h;
  }
  return undefined;
}

export interface McpConfigResult {
  /** Path to write, workspace-relative. */
  file: string;
  /** The mutation to merge into that file's JSON: { mcpServers | servers: { "agent-bridge": entry } }. */
  mutate: Record<string, any>;
}

export function isUserMcpHost(host: HostEntry): boolean {
  return host.mcpConfig.scope === "user";
}

export function isWorkspaceMcpHost(
  host: HostEntry,
): host is HostEntry & { mcpConfig: McpConfigSpec & { path: string } } {
  return !isUserMcpHost(host) && typeof host.mcpConfig.path === "string";
}

export function workspaceMcpPath(host: HostEntry): string | undefined {
  return isWorkspaceMcpHost(host) ? host.mcpConfig.path : undefined;
}

/**
 * The agent-bridge server entry for a host, in that host's own config shape.
 * `server` is the already-substituted server script path (absolute or
 * $HOME-relative). The workspace variable each host understands is taken from
 * the entry, so the config travels between machines when committed.
 */
export function mcpConfigFor(
  host: HostEntry,
  opts: { server: string; tools: string[]; serverName?: string }
): McpConfigResult {
  if (isUserMcpHost(host) || !host.mcpConfig.path) {
    throw new Error(`${host.displayName} uses a user-scoped MCP configuration, not a workspace JSON file`);
  }
  const name = opts.serverName ?? "agent-bridge";
  const wsVar = host.mcpConfig.workspaceVar ?? null;
  const entry: Record<string, any> = { command: "node", args: [opts.server] };
  if (wsVar) entry.args.push("--workspace", wsVar);
  if (host.mcpConfig.format === "roo") entry.timeout = 3600; // observed: per-server timeout 1-3600 s
  if (host.mcpConfig.alwaysAllowKey) entry[host.mcpConfig.alwaysAllowKey] = [...opts.tools];
  const section = host.mcpConfig.format === "vscode" ? "servers" : "mcpServers";
  return { file: host.mcpConfig.path, mutate: { [section]: { [name]: entry } } };
}

/**
 * Hosts already configured in the workspace folders: any registered mcpConfig
 * file whose agent-bridge entry exists, plus any folder holding `.agent-bridge/`.
 */
export function detectInstalledHosts(reg: Registry, workspaceFolders: string[]): HostEntry[] {
  const found: HostEntry[] = [];
  for (const host of reg.hosts) {
    if (!isWorkspaceMcpHost(host)) continue;
    for (const ws of workspaceFolders) {
      let cfg: any;
      try {
        cfg = JSON.parse(fs.readFileSync(path.join(ws, host.mcpConfig.path), "utf8"));
      } catch {
        continue;
      }
      const servers = cfg?.servers ?? cfg?.mcpServers ?? {};
      if (servers?.["agent-bridge"]) {
        found.push(host);
        break;
      }
    }
  }
  return found;
}
