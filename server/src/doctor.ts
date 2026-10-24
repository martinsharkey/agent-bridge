/**
 * mcp-agent-bridge/src/doctor.ts
 *
 * `agent-bridge doctor` (F3, v0.6.0): one command that checks the whole
 * install and says exactly what to fix. Each check is a pure function over
 * explicit inputs (paths, env, versions) so it can be unit-tested with
 * temp-dir fixtures; the CLI only formats. Exits 1 when any check FAILs.
 *
 * Checks (with the round-1 amendments):
 * - environment: HOME (USERPROFILE on Windows) set; node version;
 * - versions: extension, server and root package.json agree; installed VSIX matches;
 * - every MCP config naming agent-bridge resolves, including ${workspaceFolder},
 *   and its command path exists (.mcp.json, .roo/mcp.json, .bob/mcp.json, .vscode/mcp.json);
 * - Zoo's .roo/mcp.json alwaysAllow contains every bridge tool;
 * - seats: liveness per seat; WARN on two live sessions claiming one seat;
 * - multi-root: the workspace file lists the folders the bridge expects;
 * - policy.json valid, and the doorbell preamble it would produce;
 * - git identity: `git config user.name` equal to policy `owner` while a handle
 *   is set → WARN "agents commit as the owner; use -c user.name=<handle>".
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { isPidAlive, listAgents } from "./mailbox.js";
import { loadPolicy, workerInstructions, policyFile, type Policy } from "./policy.js";

export type CheckStatus = "OK" | "WARN" | "FAIL";

export interface CheckResult {
  /** Short check name, e.g. "environment". */
  name: string;
  status: CheckStatus;
  /** What was observed, one line. */
  detail: string;
  /** Exactly what to fix, one line, when not OK. */
  fix?: string;
}

export const BRIDGE_TOOLS = [
  "whoami",
  "discover",
  "send",
  "read_inbox",
  "wait_for_messages",
  "ask",
  "reply",
  "list_agents",
  "transcript",
];

const ok = (name: string, detail: string): CheckResult => ({ name, status: "OK", detail });
const warn = (name: string, detail: string, fix: string): CheckResult => ({ name, status: "WARN", detail, fix });
const fail = (name: string, detail: string, fix: string): CheckResult => ({ name, status: "FAIL", detail, fix });

// --- environment -----------------------------------------------------------

export function checkEnvironment(env: NodeJS.ProcessEnv): CheckResult {
  const problems: string[] = [];
  const home = env.HOME ?? "";
  if (!home) problems.push("HOME is not set");
  if (process.platform === "win32" && !(env.USERPROFILE ?? "")) problems.push("USERPROFILE is not set");
  const node = `node v${process.versions.node}`;
  if (problems.length > 0) return fail("environment", `${problems.join("; ")}; ${node}`, `set HOME${process.platform === "win32" ? " and USERPROFILE" : ""} in the shell that starts VS Code, then restart it from that shell`);
  return ok("environment", `HOME=${home}; ${node}`);
}

// --- versions --------------------------------------------------------------

export interface VersionInput {
  /** The bridge's install root (the repo or clone holding package.json files). */
  repo: string;
  /** Version of the installed VSIX, when one was found in the extensions dir. */
  installedVsix?: string;
  /** Fallback extension version when the file cannot be read (tests). */
  extensionVersion?: string;
}

function readVersion(file: string, fallback?: string): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { version?: string }).version ?? fallback;
  } catch {
    return fallback;
  }
}

export function checkVersions(input: VersionInput): CheckResult {
  const root = readVersion(path.join(input.repo, "package.json"));
  const server = readVersion(path.join(input.repo, "server", "package.json"));
  const ext = readVersion(path.join(input.repo, "extension", "package.json"), input.extensionVersion);
  const parts: string[] = [];
  if (root) parts.push(`root ${root}`);
  if (server) parts.push(`server ${server}`);
  if (ext) parts.push(`extension ${ext}`);
  const disagree =
    (root && server && root !== server) ||
    (root && ext && root !== ext) ||
    (server && ext && server !== ext);
  if (disagree) {
    return fail("versions", parts.join(", "), `the bridge parts disagree (${parts.join(", ")}): run npm run setup in ${input.repo} and reinstall the extension from its VSIX`);
  }
  if (!root || !server || !ext) {
    return fail("versions", parts.join(", ") || "no package.json versions found", `run npm run setup in ${input.repo} so server and extension builds match the repo`);
  }
  if (input.installedVsix === undefined) {
    return warn("versions", `${parts.join(", ")}; no installed VSIX found`, `no installed agent-bridge VSIX found: install it once per VS Code with code --install-extension ${path.join(input.repo, "extension/agent-bridge.vsix")}`);
  }
  if (input.installedVsix !== ext) {
    return fail("versions", `repo ${ext}, installed VSIX ${input.installedVsix}`, `the installed extension (${input.installedVsix}) is older/newer than the repo (${ext}): reinstall the extension from ${path.join(input.repo, "extension/agent-bridge.vsix")} and reload the window`);
  }
  return ok("versions", `${parts.join(", ")}, installed VSIX ${input.installedVsix}`);
}

// --- MCP configs -----------------------------------------------------------

/** Expand ${workspaceFolder} and ${env:VAR}/$VAR in a config path. */
export function expandConfigPath(p: string, ws: string, env: NodeJS.ProcessEnv = process.env): string {
  return p
    .replace(/\$\{workspaceFolder\}/g, ws)
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => env[v] ?? "")
    .replace(/\$\{HOME\}/g, env.HOME ?? "")
    .replace(/\$HOME/g, env.HOME ?? "");
}

interface McpEntry {
  file: string;
  command: string;
  args: string[];
}

/** Every server entry named agent-bridge in the workspace's MCP config files. */
export function findMcpEntries(ws: string): McpEntry[] {
  const files = [
    path.join(ws, ".mcp.json"),
    path.join(ws, ".roo", "mcp.json"),
    path.join(ws, ".bob", "mcp.json"),
    path.join(ws, ".vscode", "mcp.json"),
  ];
  const out: McpEntry[] = [];
  for (const file of files) {
    let cfg: any;
    try {
      cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue; // absent or unreadable: not configured there
    }
    // .vscode/mcp.json nests under "servers"; the others under "mcpServers".
    const servers = cfg?.servers ?? cfg?.mcpServers ?? {};
    const entry = servers?.["agent-bridge"];
    if (entry && typeof entry.command === "string") {
      out.push({ file, command: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [] });
    }
  }
  return out;
}

export function checkMcpConfigs(ws: string): CheckResult {
  const entries = findMcpEntries(ws);
  if (entries.length === 0) {
    return warn("mcp-configs", "no MCP config in this workspace names agent-bridge", `run agent-bridge init ${ws} to configure Claude Code and Zoo`);
  }
  const problems: string[] = [];
  for (const e of entries) {
    if (e.command !== "node") {
      problems.push(`${e.file}: command is "${e.command}", expected "node"`);
      continue;
    }
    const script = e.args.find((a) => a.endsWith("index.js") || a.endsWith("agent-bridge.mjs"));
    if (!script) {
      problems.push(`${e.file}: no server script in args [${e.args.join(", ")}]`);
      continue;
    }
    const expanded = expandConfigPath(script, ws);
    if (expanded.includes("${")) {
      problems.push(`${e.file}: could not expand ${script}`);
      continue;
    }
    if (!fs.existsSync(expanded)) {
      problems.push(`${e.file}: ${script} resolves to ${expanded}, which does not exist`);
    }
  }
  if (problems.length > 0) {
    return fail("mcp-configs", `${entries.length} agent-bridge config(s); ${problems.length} problem(s)`, `fix or regenerate: ${problems.join("; ")} (agent-bridge init rewrites them)`);
  }
  return ok("mcp-configs", `${entries.length} agent-bridge config(s) resolve: ${entries.map((e) => path.relative(ws, e.file)).join(", ")}`);
}

// --- Zoo alwaysAllow -------------------------------------------------------

export function checkAlwaysAllow(ws: string): CheckResult {
  let cfg: any;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
  } catch {
    return warn("alwaysAllow", "no .roo/mcp.json in this workspace", `run agent-bridge init ${ws}, or ignore this if Zoo is not used here`);
  }
  const entry = cfg?.mcpServers?.["agent-bridge"];
  if (!entry) {
    return warn("alwaysAllow", ".roo/mcp.json has no agent-bridge server", `run agent-bridge init ${ws} to configure Zoo`);
  }
  const allow: string[] = Array.isArray(entry.alwaysAllow) ? entry.alwaysAllow : [];
  const missing = BRIDGE_TOOLS.filter((t) => !allow.includes(t));
  if (missing.length > 0) {
    return fail("alwaysAllow", `alwaysAllow is missing ${missing.join(", ")}`, `add ${missing.join(", ")} to .roo/mcp.json mcpServers["agent-bridge"].alwaysAllow (the extension also restores them automatically)`);
  }
  return ok("alwaysAllow", `alwaysAllow covers all ${BRIDGE_TOOLS.length} bridge tools`);
}

// --- seats -----------------------------------------------------------------

export function checkSeats(ws: string): CheckResult {
  const agents = listAgents(ws);
  if (agents.length === 0) {
    return warn("seats", "no seats registered yet", `open the workspace in VS Code with the extension, or run a server/CLI once, so seats register`);
  }
  const dead = agents.filter((a) => !a.alive);
  const alive = agents.filter((a) => a.alive);
  // Two live sessions on one seat cannot be told apart by pid: the same seat
  // file is overwritten by each heartbeat, so the check is on distinct pids
  // seen in the audit trail within a short window — approximated here by the
  // seat record's pid plus any waker lock still held by another live pid.
  const lockPids: number[] = [];
  try {
    for (const f of fs.readdirSync(path.join(ws, ".agent-bridge", "agents"))) {
      const m = /^([a-z0-9-]+)\.waker\.pid$/.exec(f);
      if (m) {
        const pid = Number(fs.readFileSync(path.join(ws, ".agent-bridge", "agents", f), "utf8"));
        if (pid && isPidAlive(pid)) lockPids.push(pid);
      }
    }
  } catch {
    /* no agents dir */
  }
  const doubleSeat = alive.length > 0 && lockPids.some((p) => !alive.some((a) => a.pid === p));
  if (dead.length > 0) {
    return warn("seats", `${alive.length} live, ${dead.length} offline: ${dead.map((a) => a.name).join(", ")}`, `seats ${dead.map((a) => a.name).join(", ")} are offline (their process has gone); they rejoin when their host reconnects`);
  }
  if (doubleSeat) {
    return warn("seats", "more than one live session appears to hold a seat", `two live sessions are claiming one seat; check for a second VS Code window on this workspace and close one`);
  }
  return ok("seats", `${alive.length} seat(s), all live: ${alive.map((a) => a.name).join(", ")}`);
}

// --- multi-root ------------------------------------------------------------

export function checkMultiRoot(ws: string, workspaceFolders: string[], workspaceFile?: string): CheckResult {
  if (!workspaceFile) return ok("multi-root", "single-folder workspace");
  let cfg: any;
  try {
    cfg = JSON.parse(fs.readFileSync(workspaceFile, "utf8"));
  } catch {
    return warn("multi-root", `cannot read workspace file ${workspaceFile}`, `fix the JSON in ${workspaceFile}`);
  }
  const folders: string[] = Array.isArray(cfg?.folders)
    ? cfg.folders.map((f: any) => (typeof f === "string" ? f : f?.path)).filter((p: unknown): p is string => typeof p === "string")
    : [];
  const base = path.dirname(path.resolve(workspaceFile));
  const expected = workspaceFolders.map((f) => path.resolve(f));
  const listed = folders.map((f) => path.resolve(base, f));
  const missing = expected.filter((e) => !listed.includes(e));
  const unopened = listed.filter((l) => !expected.includes(l));
  if (missing.length > 0 || unopened.length > 0) {
    const bits: string[] = [];
    if (missing.length) bits.push(`not in the workspace file: ${missing.map((m) => path.relative(base, m)).join(", ")}`);
    if (unopened.length) bits.push(`in the file but not open: ${unopened.map((m) => path.relative(base, m)).join(", ")}`);
    return warn("multi-root", bits.join("; "), `the workspace file and the open folders differ (${bits.join("; ")}); open every folder listed in ${path.basename(workspaceFile)}`);
  }
  return ok("multi-root", `workspace file lists all ${expected.length} open folder(s)`);
}

// --- policy ----------------------------------------------------------------

export function checkPolicy(ws: string): CheckResult {
  const pr = loadPolicy(ws);
  if (!pr.present) return ok("policy", "no policy.json: default preamble, no handles (today's behaviour)");
  if (pr.error) return fail("policy", `invalid policy.json: ${pr.error}`, `fix ${policyFile(ws)}: ${pr.error}`);
  const p = pr.policy!;
  const bits: string[] = [];
  if (p.workspace) bits.push(`workspace ${p.workspace}`);
  if (p.lead) bits.push(`lead ${p.lead}`);
  if (p.workers) bits.push(`git ${p.workers.git ?? "unset"}, shell ${p.workers.shell ?? "unset"}`);
  if (p.handles) bits.push(`handles ${Object.keys(p.handles).length}`);
  const preamble = workerInstructions(p, p.lead ?? "zoo");
  return ok("policy", `${bits.join("; ")}; doorbell preamble it would produce: "${preamble}"`);
}

// --- git identity ----------------------------------------------------------

/** `git config user.name` in the workspace repo, or undefined outside a repo. */
export function gitUserName(ws: string): string | undefined {
  try {
    const v = execFileSync("git", ["config", "user.name"], { cwd: ws, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

export function checkGitIdentity(ws: string, gitName: string | undefined): CheckResult {
  const pr = loadPolicy(ws);
  if (!pr.present || pr.error) {
    return ok("git-identity", "no valid policy, so no owner to compare against");
  }
  const p = pr.policy!;
  const handles = Object.values(p.handles ?? {});
  if (handles.length === 0 || !p.owner) return ok("git-identity", "no owner or no handles in policy; nothing to compare");
  if (gitName === undefined) return ok("git-identity", "not a git repo or no user.name set");
  if (gitName === p.owner) {
    return warn(
      "git-identity",
      `git user.name is "${gitName}", the owner named in policy`,
      `agents commit as the owner; use -c user.name=<handle> (e.g. git -c user.name=${handles[0]} -c user.email=${handles[0].toLowerCase().replace(/[^a-z0-9]+/g, "-")}@users.noreply.github.com commit)`
    );
  }
  return ok("git-identity", `git user.name is "${gitName}", not the owner "${p.owner}"`);
}

// --- the whole doctor ------------------------------------------------------

export interface DoctorInput {
  /** Bridge install root, for version checks. */
  repo: string;
  /** Folders open in this VS Code window. */
  workspaceFolders: string[];
  /** The .code-workspace file path, when a multi-root workspace is open. */
  workspaceFile?: string;
  /** Installed VSIX version, when found. */
  installedVsix?: string;
  /** Environment (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface DoctorReport {
  checks: CheckResult[];
  anyFail: boolean;
  exitCode: number;
}

/** Find the installed agent-bridge VSIX version in VS Code's extensions dir. */
export function findInstalledVsix(extensionsDir?: string): string | undefined {
  const dir =
    extensionsDir ??
    (process.env.VSCODE_EXTENSIONS_DIR ??
      (() => {
        const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
        return home ? path.join(home, ".vscode", "extensions") : undefined;
      })());
  if (!dir) return undefined;
  try {
    const hit = fs
      .readdirSync(dir)
      .filter((d) => /^martinsharkey\.agent-bridge-\d/.test(d))
      .sort()
      .pop();
    if (!hit) return undefined;
    return (JSON.parse(fs.readFileSync(path.join(dir, hit, "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

export function runDoctor(ws: string, input: DoctorInput): DoctorReport {
  const checks: CheckResult[] = [
    checkEnvironment(input.env ?? process.env),
    checkVersions({ repo: input.repo, installedVsix: input.installedVsix }),
    checkMcpConfigs(ws),
    checkAlwaysAllow(ws),
    checkSeats(ws),
    checkMultiRoot(ws, input.workspaceFolders, input.workspaceFile),
    checkPolicy(ws),
    checkGitIdentity(ws, gitUserName(ws)),
  ];
  const anyFail = checks.some((c) => c.status === "FAIL");
  return { checks, anyFail, exitCode: anyFail ? 1 : 0 };
}
