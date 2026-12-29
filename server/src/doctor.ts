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
 * - mailboxes (#57): one mailbox per window; a stray (never initialised)
 *   `.agent-bridge/` WARNs by name; two folders configured for one host FAIL;
 * - policy.json valid, and the doorbell preamble it would produce;
 * - git identity: `git config user.name` equal to policy `owner` while a handle
 *   is set → WARN "agents commit as the owner; use -c user.name=<handle>".
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// #84 part 2: doorbell liveness is the doorbell's own heartbeat record, never
// the MCP seat record (an MCP-only seat is a dead doorbell that looks live).
import { isPidAlive, listAgents, doorbellState } from "./mailbox.js";
// SDK-free (front-state, not front: doctor must load in a tree without
// server/node_modules — a temp repo, a stripped install).
import { newestRuntimeRelease, readFrontState, frontStateFile, cmpVersions } from "./front-state.js";
export { frontStateFile };
import { readFileSync } from "node:fs";

/** The server's own version (server/package.json), the source frontVersion() reads. */
function serverVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
import { loadPolicy, workerInstructions, policyFile, recordedHosts, commandsHash, loadApprovedCommands, effectiveCommands, refusedAllowEntry, type Policy } from "./policy.js";
import { loadRegistry, mergeHosts, toolsList, type HostEntry, type Registry } from "./hosts.js";
import { verifyJournal, journalFile, readJournalWriteFailures } from "./journal.js";
import { verifyAudit, auditFile, readAuditWriteFailures } from "./mailbox.js";
import { configuredHosts, isStray } from "./workspace.js";
// #119 follow-up (2026-11-01): the ONE shared predicate that decides whether a
// hook command is an agent-bridge CLI call — used by this checker and by the
// CLI's writeHostHooks writer alike, so what FAILs here is exactly what the
// repair replaces (hook-command.ts).
import { isAgentBridgeHookCommand } from "./hook-command.js";
export { isAgentBridgeHookCommand, BRIDGE_HOOK_COMMAND_RE } from "./hook-command.js";
// #79 stage 2 (spec test 14): the source-library corpus loader, for the
// catalogue sha256 check. corpus.ts uses only node: crypto/fs/path (no SDK),
// so doctor still loads in a tree without server/node_modules.
import { loadCorpusIndex, profileCorpusRoots, profileHasSourceLibrary } from "./source-library/corpus.js";
// The mesh config and gateway heartbeat: both modules import nothing network-related.
import { configFile as meshConfigFile, loadConfig as loadMeshConfig, type MeshConfig } from "./mesh/config.js";
import { gatewayRunning } from "./mesh/client.js";
export { profileCorpusRoots, profileHasSourceLibrary };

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

export { BRIDGE_TOOLS } from "./hosts.js";
import { BRIDGE_TOOLS } from "./hosts.js";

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
  /**
   * v0.7.11 (#160, Part 1 review): the installed VSIX's OWN folder (the
   * …/martinsharkey.agent-bridge-<version> dir), resolved once by
   * findInstalledVsixDir — the caller never an extensions dir. The shim check
   * fingerprints it directly and never searches again.
   */
  installedVsixDir?: string;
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
  // v0.7.11 (#160): the VSIX is the shim. An update hot-swaps doorbell.js and
  // reinstalls the VSIX only when the shim changes, so the installed VSIX
  // VERSION drifting from the release is normal (doorbell-only releases
  // never reinstall it). FAIL only when the installed shim differs from the
  // shim this release needs, judged by the updater's own shimFingerprint
  // (sha256 of extension.js + package.json contributes — extension/updater.js,
  // the same record the updater's reload decision reads at updater.js:1423).
  // Reused through the same createRequire route as compareVersions, never a
  // second hasher.
  // Part 1 review (2026-11-11): input.installedVsixDir is the VSIX's OWN
  // folder, resolved once by the caller (runDoctor: findInstalledVsixDir);
  // it is fingerprinted directly, never searched for again. The pre-#160
  // version-string branch is gone: nothing reaches it.
  if (input.installedVsixDir !== undefined) {
    const { shimFingerprint } = require("../../extension/updater.js") as { shimFingerprint: (dir: string) => string };
    const repoFp = shimFingerprint(path.join(input.repo, "extension"));
    const installedFp = shimFingerprint(input.installedVsixDir);
    const installedVersion = readVersion(path.join(input.installedVsixDir, "package.json"));
    // shimFingerprint reports "missing" for unreadable parts, so two broken
    // folders would compare equal ("missing:missing"). Any "missing" on
    // either side is can't-compute and FAILs outright (the #160 condition).
    if (repoFp.includes("missing") || installedFp.includes("missing")) {
      return fail(
        "versions",
        `installed VSIX ${installedVersion}: its shim cannot be read (repo ${repoFp.includes("missing") ? "shim unreadable in the repo" : "shim unreadable in the installed VSIX"})`,
        `the shim fingerprint cannot be computed: reinstall the extension from ${path.join(input.repo, "extension/agent-bridge.vsix")} and reload the window`,
      );
    }
    if (repoFp !== installedFp) {
      return fail(
        "versions",
        `repo ${ext}, installed VSIX ${installedVersion}; the shim changed and the new one is not installed`,
        `this release changed the extension shim (extension.js or its manifest commands/settings): reinstall the extension from ${path.join(input.repo, "extension/agent-bridge.vsix")} and reload the window`,
      );
    }
    return ok("versions", `${parts.join(", ")}, installed VSIX ${installedVersion} (shim unchanged since that install; doorbell-only releases need no reinstall)`);
  }
  return warn("versions", `${parts.join(", ")}; no installed VSIX found`, `no installed agent-bridge VSIX found: install it once per VS Code with code --install-extension ${path.join(input.repo, "extension/agent-bridge.vsix")}`);
}

// --- MCP configs -----------------------------------------------------------

/**
 * The home folder the way this host's platform resolves it (#50): HOME, or
 * USERPROFILE on Windows when HOME is not set (VS Code's own extensions path
 * is %USERPROFILE%\.vscode\extensions there — corpora/vendor/vscode/
 * publishing-extension.md:386). Claude Code's ${VAR} expansion reads the
 * process env (corpora/vendor/claude-code/mcp.md:658), where Windows shells
 * export USERPROFILE, not HOME.
 */
function homeFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (env.HOME) return env.HOME;
  if (platform === "win32" && env.USERPROFILE) return env.USERPROFILE;
  return "";
}

/** Expand ${workspaceFolder} and ${env:VAR}/$VAR in a config path (legacy generic form). */
export function expandConfigPath(p: string, ws: string, env: NodeJS.ProcessEnv = process.env): string {
  return p
    .replace(/\$\{workspaceFolder\}/g, ws)
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => env[v] ?? "")
    .replace(/\$\{HOME\}/g, env.HOME ?? "")
    .replace(/\$HOME/g, env.HOME ?? "");
}

/**
 * #50/O: expand a config path with ITS OWN host's rules, not a generic one.
 * - roo/vscode formats: ${workspaceFolder}, ${env:VAR} (corpora/vendor/zoo-code
 *   mcp observation; docs/vendor/vscode/mcp-configuration.md:40), ${HOME}, $HOME;
 * - claude format: ${VAR} and ${VAR:-default} (corpora/vendor/claude-code/
 *   mcp.md:658-659), ${HOME}, $HOME — HOME resolving with USERPROFILE on
 *   Windows;
 * - bob format: ${workspaceFolder} (observed in the template's .bob/mcp.json),
 *   ${HOME}, $HOME.
 * Anything else is left literal on purpose, so doctor can FAIL on it.
 */
export function expandConfigPathForHost(
  p: string,
  ws: string,
  host: HostEntry,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const home = homeFor(env, platform);
  const format = host.mcpConfig.format;
  let out = p.replace(/\$\{workspaceFolder\}/g, ws);
  if (format === "roo" || format === "vscode") {
    out = out.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => env[v] ?? "");
  } else if (format === "claude") {
    // ${VAR} and ${VAR:-default} (mcp.md:658-659). HOME resolves with
    // USERPROFILE on Windows, so it is handled by homeFor, not env.HOME.
    // CLAUDE_PROJECT_DIR (mcp.md:119) is set in the server's own env by the
    // host; doctor expands it against the workspace it is checking, whatever
    // the `:-` default says, because that is the project root it names.
    out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, v: string, d?: string) => {
      if (v === "HOME") return home;
      if (v === "CLAUDE_PROJECT_DIR") return env[v] ?? ws;
      return env[v] ?? d ?? "";
    });
  }
  return out.replace(/\$\{HOME\}/g, home).replace(/\$HOME/g, home);
}

interface McpEntry {
  file: string;
  command: string;
  args: string[];
  /** The host whose config file this is (first registry host for a shared file). */
  host: HostEntry;
}

/**
 * The registry for this workspace: shipped entries plus policy `hosts`
 * overrides. A `root` with no registry (a test fixture) yields an empty
 * registry rather than an error, so doctor still runs every other check.
 */
export function workspaceRegistry(ws: string, root?: string): Registry {
  const pr = loadPolicy(ws);
  const policyHosts = pr.error ? undefined : pr.policy?.hosts;
  try {
    return mergeHosts(loadRegistry(root), policyHosts);
  } catch {
    return mergeHosts({ hosts: [] }, policyHosts);
  }
}

/**
 * Every server entry named agent-bridge in the workspace's MCP config files
 * (registry-driven). O: several registry hosts can share one file (zoo and
 * roo both use .roo/mcp.json) — de-duplicated by file path, so a shared file
 * is reported once, with its first registry host's rules.
 */
export function findMcpEntries(ws: string, root?: string): McpEntry[] {
  const byFile = new Map<string, HostEntry>();
  for (const h of workspaceRegistry(ws, root).hosts) {
    const file = path.join(ws, ...h.mcpConfig.path.split("/"));
    if (!byFile.has(file)) byFile.set(file, h);
  }
  const out: McpEntry[] = [];
  for (const [file, host] of byFile) {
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
      out.push({ file, command: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [], host });
    }
  }
  return out;
}

export function checkMcpConfigs(
  ws: string,
  root?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): CheckResult {
  const entries = findMcpEntries(ws, root);
  if (entries.length === 0) {
    return warn("mcp-configs", "no MCP config in this workspace names agent-bridge", `run agent-bridge init ${ws} to configure the hosts you use`);
  }
  const problems: string[] = [];
  for (const e of entries) {
    if (e.command !== "node") {
      problems.push(`${e.file}: command is "${e.command}", expected "node"`);
      continue;
    }
    // v0.7.0: the entry points at front.js (Task 12); index.js is a
    // pre-0.7 entry that the self-heal migrates.
    const script = e.args.find((a) => a.endsWith("front.js") || a.endsWith("index.js") || a.endsWith("agent-bridge.mjs"));
    if (!script) {
      problems.push(`${e.file}: no server script in args [${e.args.join(", ")}]`);
      continue;
    }
    // #50/O: each config expands with its own host's rules and platform, and a
    // literal "${" left after that is a FAIL (Claude Code loads the config with
    // the text unexpanded — mcp.md:689 — and the server never starts).
    const expanded = expandConfigPathForHost(script, ws, e.host, env, platform);
    if (expanded.includes("${")) {
      const literal = expanded.match(/\$\{[^}]*\}/)?.[0] ?? "${…}";
      problems.push(`${e.file}: ${literal} not expanded by ${e.host.displayName} (${e.host.mcpConfig.format} format); set the variable or rewrite the entry`);
      continue;
    }
    // v0.6.8 (#53, spec §11): every bridge path must resolve inside the
    // workspace. A home or absolute path outside it FAILs (one copy per
    // workspace; the config must point at the workspace runtime).
    const resolved = path.resolve(expanded);
    const inside = resolved === ws || resolved.startsWith(ws + path.sep);
    if (!inside) {
      problems.push(`${e.file}: ${script} resolves to ${expanded}, outside the workspace; agent-bridge runs from <workspace>/.agent-bridge/runtime/`);
      continue;
    }
    if (!fs.existsSync(resolved)) {
      problems.push(`${e.file}: ${script} resolves to ${expanded}, which does not exist`);
    }
  }
  if (problems.length > 0) {
    return fail("mcp-configs", `${entries.length} agent-bridge config(s); ${problems.length} problem(s)`, `fix or regenerate: ${problems.join("; ")} (agent-bridge init rewrites them)`);
  }
  return ok("mcp-configs", `${entries.length} agent-bridge config(s) resolve: ${[...new Set(entries.map((e) => path.relative(ws, e.file)))].join(", ")}`);
}

// --- #119: runtime versions in configs and hooks ----------------------------

/**
 * #119 point 2: every MCP config must point at the NEWEST runtime installed
 * under .agent-bridge/runtime/ (or exactly at a `runtime.pin` in policy — the
 * pin is the only way an older version is held). A config on an older runtime
 * is a downgrade: it is how a stale home CLI's self-heal left the workspace
 * (issue #119), and it FAILs with the fix. Reuses cmpVersions from
 * front-state.ts (never a second comparator) and findMcpEntries' registry
 * shape, comparing the version the config names through a
 * `/runtime/<version>/` segment against the newest installed folder.
 */
export function checkMcpConfigVersions(ws: string, root?: string): CheckResult {
  const installed = installedRuntimeVersions(ws);
  if (installed.length === 0) {
    return ok("mcp-config-versions", "no runtime installed in this workspace; nothing to compare");
  }
  const newest = installed[installed.length - 1];
  const pin = (() => {
    try {
      const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8")) as { runtime?: { pin?: string } };
      return pol?.runtime?.pin && /^\d+\.\d+\.\d+$/.test(pol.runtime.pin) ? pol.runtime.pin : null;
    } catch {
      return null;
    }
  })();
  const entries = findMcpEntries(ws, root);
  const stale: string[] = [];
  for (const e of entries) {
    const v = runtimeVersionInArgs(e.args);
    if (!v) continue; // no version segment: a path shape the other checks cover
    if (pin ? v === pin : v === newest) continue;
    stale.push(`${path.relative(ws, e.file)} points at runtime ${v} (newest installed ${newest}${pin ? `, runtime.pin ${pin}` : ""})`);
  }
  if (stale.length > 0) {
    const why = pin
      ? `the pin (${pin}) is the version every config must name`
      : `holding a workspace at an older release is a policy pin (runtime.pin), never a config edit`;
    return fail(
      "mcp-config-versions",
      `${stale.length} of ${entries.length} agent-bridge config(s) on an older runtime: ${stale.join("; ")}`,
      `run agent-bridge doctor --fix to repoint every config at runtime ${pin ?? newest}; ${why}`,
    );
  }
  return ok("mcp-config-versions", `${entries.length} config(s) point at runtime ${pin ?? newest} (${pin ? `runtime.pin ${pin}` : "the newest installed"})`);
}

/**
 * #119 point 1: every host with a hooksPath must run the workspace runtime's
 * CLI in its hook commands — the path cliFor() builds,
 * <workspace>/.agent-bridge/runtime/<newest-or-pin>/cli/agent-bridge.mjs (the
 * CLI's own variable for its workspace: ${CLAUDE_PROJECT_DIR} for the
 * claude-code-hooks API, "." for the bob api). A hook running any other
 * agent-bridge CLI — a stale home copy (0.6.1), an older runtime — FAILs,
 * naming the hook file and the command: that hook's self-heal runs the OLD
 * code (the #119 downgrade). The fix is `agent-bridge doctor --fix`, which the
 * BRIDGE runs (the owner ruling of 2026-11-01: "The bridge changes hooks not
 * me. I've never changed a hook ever." — the bridge owns the repair, on the
 * doorbell's activation and after an update, not the owner). Commands that are
 * not agent-bridge CLI calls are the host's own and are never judged here.
 */
export function checkHooksRuntime(ws: string, root?: string): CheckResult {
  const hosts = workspaceRegistry(ws, root).hosts.filter((h) => h.hooksPath);
  if (hosts.length === 0) return ok("hooks-runtime", "no host with a hooks file registered here");
  const installed = installedRuntimeVersions(ws);
  const target = (() => {
    if (installed.length === 0) return null;
    try {
      const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8")) as { runtime?: { pin?: string } };
      return pol?.runtime?.pin && installed.includes(pol.runtime.pin) ? pol.runtime.pin : installed[installed.length - 1];
    } catch {
      return installed[installed.length - 1];
    }
  })();
  const stale: string[] = [];
  let checked = 0;
  for (const host of hosts) {
    const file = path.join(ws, ...host.hooksPath!.split("/"));
    let cfg: any;
    try {
      cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue; // no hooks file: the hooks-missing check covers it
    }
    // The variable the CLI's own hook writer uses for this host's workspace
    // (writeHostHooks): the claude-code-hooks api's documented env var, else a
    // plain relative path (the api schema value, never a seat).
    const cliVar = host.api === "claude-code-hooks" ? "${CLAUDE_PROJECT_DIR}" : ".";
    for (const ev of Object.keys(cfg.hooks ?? {})) {
      for (const g of cfg.hooks[ev] ?? []) {
        for (const h of g?.hooks ?? []) {
          // The shared predicate (hook-command.ts): quoted paths and any
          // home-variable form count as ours; everything else is skipped.
          if (!isAgentBridgeHookCommand(h?.command)) continue;
          checked++;
          if (target && !h.command.includes(`.agent-bridge/runtime/${target}/cli/agent-bridge.mjs`)) {
            stale.push(`${host.hooksPath}: "${h.command}" does not run the workspace runtime CLI (${cliVar}/.agent-bridge/runtime/${target}/cli/agent-bridge.mjs)`);
          }
        }
      }
    }
  }
  if (stale.length > 0) {
    return fail(
      "hooks-runtime",
      `${stale.length} hook command(s) run a stale agent-bridge CLI: ${stale.join("; ")}`,
      "the bridge repairs this itself: `agent-bridge doctor --fix` rewrites every agent-bridge hook to the workspace runtime CLI (the doorbell runs the same repair on activation and after an update)",
    );
  }
  return ok(
    "hooks-runtime",
    checked > 0
      ? `${checked} agent-bridge hook command(s) run the workspace runtime CLI${target ? ` (runtime ${target})` : ""}`
      : "no agent-bridge hook commands in this workspace's hook files",
  );
}

/**
 * The runtime versions installed under <ws>/.agent-bridge/runtime/ (folders
 * with an agent-bridge package.json), oldest-first. The comparator is the
 * front's own cmpVersions (front-state.ts), never a second one.
 */
function installedRuntimeVersions(ws: string): string[] {
  const runtime = path.join(ws, ".agent-bridge", "runtime");
  let versions: string[] = [];
  try {
    versions = fs
      .readdirSync(runtime)
      .filter((d) => {
        if (d === "staging" || d === "previous" || !/^\d+\.\d+\.\d+$/.test(d)) return false;
        try {
          const p = JSON.parse(fs.readFileSync(path.join(runtime, d, "package.json"), "utf8")) as { name?: string };
          return p?.name === "agent-bridge";
        } catch {
          return false;
        }
      })
      .sort(cmpVersions);
  } catch {
    return [];
  }
  return versions;
}

/** The `<version>` in a `/runtime/<version>/` segment of an arg, if any. */
function runtimeVersionInArgs(args: string[]): string | undefined {
  for (const a of args) {
    const m = /\/runtime\/(\d+\.\d+\.\d+)\//.exec(String(a));
    if (m) return m[1];
  }
  return undefined;
}

// --- alwaysAllow, per configured host (registry-driven) --------------------

/**
 * For every registry host whose config file exists in this workspace and whose
 * format carries an alwaysAllow key, check that all bridge tools are listed.
 * Hosts not configured here are not a failure.
 */
export function checkAlwaysAllow(ws: string, root?: string): CheckResult {
  const reg = workspaceRegistry(ws, root);
  let checked = 0;
  let incomplete = 0;
  const problems: string[] = [];
  // O: several registry hosts can share one config file (zoo and roo both use
  // .roo/mcp.json). De-duplicate by file path: one file, one finding.
  const byFile = new Map<string, HostEntry>();
  for (const host of reg.hosts) {
    if (!host.mcpConfig.alwaysAllowKey) continue;
    const file = path.join(ws, ...host.mcpConfig.path.split("/"));
    if (!byFile.has(file)) byFile.set(file, host);
  }
  for (const host of byFile.values()) {
    const key = host.mcpConfig.alwaysAllowKey!;
    const file = path.join(ws, ...host.mcpConfig.path.split("/"));
    let cfg: any;
    try {
      cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue; // host not used in this workspace
    }
    const section = cfg?.servers ?? cfg?.mcpServers ?? {};
    const entry = section?.["agent-bridge"];
    if (!entry) continue;
    checked++;
    const allow: string[] = Array.isArray(entry[key]) ? entry[key] : [];
    const gone = BRIDGE_TOOLS.filter((t) => !allow.includes(t));
    if (gone.length > 0) {
      incomplete++;
      // #110: the front advertises every bridge tool (verified: front.js
      // tools/list == BRIDGE_TOOLS), so a missing tool was removed by the
      // HOST's own always-allow toggle (Zoo 3.93 McpHub.updateServerToolList,
      // reached from the webview's toggleToolAlwaysAllow — Tier B record
      // corpora/vendor/zoo-code/observed/mcp-alwaysallow-writer-3.93.md),
      // which rewrites the config pretty-printed. Say so: it is not a bridge
      // fault, and the doorbell's repair re-appends the tool when idle.
      problems.push(`${host.mcpConfig.path}: ${key} missing ${gone.join(", ")} (the host removed it via an always-allow toggle in its interface, not a bridge fault; the extension restores it automatically)`);
    }
  }
  if (checked === 0) {
    return warn("alwaysAllow", "no host config with an alwaysAllow key in this workspace", `run agent-bridge init ${ws}, or ignore this if no such host is used here`);
  }
  if (incomplete > 0) {
    return fail("alwaysAllow", `${incomplete} of ${checked} host config(s) incomplete: ${problems.join("; ")}`, `re-allow the missing tools in the host's MCP view, or let the extension restore them: ${problems.join("; ")}`);
  }
  return ok("alwaysAllow", `alwaysAllow covers all ${BRIDGE_TOOLS.length} bridge tools in ${checked} host config(s)`);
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

/**
 * Every *.code-workspace file in `ws` that lists it as a folder. A folder can
 * be opened through a workspace file even when VS Code does not report one
 * (e.g. "My Project.code-workspace" at the repo root, with ../.. folders).
 */
export function findWorkspaceFiles(ws: string): string[] {
  try {
    return fs
      .readdirSync(ws)
      .filter((f) => f.endsWith(".code-workspace"))
      .map((f) => path.join(ws, f));
  } catch {
    return [];
  }
}

export function checkMultiRoot(ws: string, workspaceFolders: string[], workspaceFile?: string): CheckResult {
  // A workspace file the caller knows about beats any found on disk.
  const candidates = workspaceFile ? [workspaceFile, ...findWorkspaceFiles(ws).filter((f) => f !== workspaceFile)] : findWorkspaceFiles(ws);
  if (candidates.length === 0) return ok("multi-root", "single-folder workspace");
  const bits: string[] = [];
  for (const file of candidates) {
    const r = checkMultiRootFile(ws, workspaceFolders, file);
    if (r.status !== "OK") bits.push(`${path.basename(file)}: ${r.detail}`);
  }
  if (bits.length > 0) return warn("multi-root", bits.join("; "), `open every folder listed in the workspace file(s); ${bits.join("; ")}`);
  return ok("multi-root", `${candidates.length} workspace file(s) list all ${workspaceFolders.length} open folder(s): ${candidates.map((f) => path.basename(f)).join(", ")}`);
}

function checkMultiRootFile(ws: string, workspaceFolders: string[], workspaceFile: string): CheckResult {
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

// --- mailboxes (#57) ----------------------------------------------------------

/** Folders a workspace file lists, resolved against the file's own folder. */
function listedFolders(workspaceFile: string): string[] {
  try {
    const cfg = JSON.parse(fs.readFileSync(workspaceFile, "utf8"));
    const base = path.dirname(path.resolve(workspaceFile));
    return (Array.isArray(cfg?.folders) ? cfg.folders : [])
      .map((f: any) => (typeof f === "string" ? f : f?.path))
      .filter((p: unknown): p is string => typeof p === "string")
      .map((p: string) => path.resolve(base, p));
  } catch {
    return [];
  }
}

/**
 * Every folder that shares a window with `ws`: the open folders, plus the
 * folders of any workspace file in `ws` or its parent that lists `ws`.
 */
export function windowFolders(ws: string, workspaceFolders: string[], workspaceFile?: string): string[] {
  const self = path.resolve(ws);
  const files = [
    ...(workspaceFile ? [workspaceFile] : []),
    ...findWorkspaceFiles(ws),
    ...findWorkspaceFiles(path.dirname(self)),
  ];
  const all = new Set([self, ...workspaceFolders.map((f) => path.resolve(f))]);
  for (const file of files) {
    const listed = listedFolders(file);
    if (listed.includes(self)) for (const f of listed) all.add(f);
  }
  return [...all];
}

export function checkMailboxes(ws: string, workspaceFolders: string[], workspaceFile?: string, root?: string): CheckResult {
  const folders = windowFolders(ws, workspaceFolders, workspaceFile);
  const byHost = new Map<string, string[]>();
  for (const f of folders) {
    for (const h of configuredHosts(f, workspaceRegistry(f, root))) byHost.set(h.id, [...(byHost.get(h.id) ?? []), f]);
  }
  const ties = [...byHost].filter(([, fs]) => fs.length > 1);
  if (ties.length) {
    const detail = ties.map(([id, fs]) => `${id} is configured in ${fs.join(" and ")}`).join("; ");
    return fail("mailboxes", `ambiguous: ${detail}; the doorbell attaches to none of them`,
      "remove the agent-bridge entry from all but one of those folders, or open them in separate windows");
  }
  const strays = folders.filter((f) => isStray(f, workspaceRegistry(f, root)));
  const mailboxes = folders.filter((f) => fs.existsSync(path.join(f, ".agent-bridge")) && !strays.includes(f));
  const bits: string[] = [];
  if (strays.length) bits.push(`never-initialised mailbox ignored: ${strays.map((f) => path.join(f, ".agent-bridge")).join(", ")}`);
  if (mailboxes.length > 1) bits.push(`${mailboxes.length} mailboxes in one window: ${mailboxes.join(", ")}`);
  if (bits.length) {
    return warn("mailboxes", bits.join("; "),
      strays.length ? `remove ${strays.map((f) => path.join(f, ".agent-bridge")).join(", ")}, or run \`agent-bridge init\` there if it should be a bridge workspace` : "keep one bridge workspace per window");
  }
  return ok("mailboxes", `one mailbox in this window (${folders.length} folder(s) checked)`);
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
  if (p.workers) bits.push(`git ${p.workers.git ?? "unset"}, shell ${p.workers.shell ?? "unset"}, files ${p.workers.files ?? "unchecked"}`);
  if (p.handles) bits.push(`handles ${Object.keys(p.handles).length}`);
  const preamble = workerInstructions(p, defaultWorkerSeat(ws, p));
  return ok("policy", `${bits.join("; ")}; doorbell preamble it would produce: "${preamble}"`);
}

/**
 * #62: has the owner's approved command policy reached each roo-family seat?
 * The doorbell records the hash it applied in .agent-bridge/applied-commands-<seat>.json.
 * v0.7.7 round 6 (#62): every doorbell start marks that record
 * appliedThisStart: false (extension/doorbell.js, the appliedCommandsHash
 * comment cites the Zoo evidence); such a record is not yet applied until the
 * next task re-applies the list — round 7: reported as information, not a
 * WARN. Only a recorded hash that differs from the effective list WARNs.
 */
export function checkCommandPolicy(ws: string, repo?: string): CheckResult {
  const pr = loadPolicy(ws);
  const hash = pr.error ? undefined : commandsHash(pr.policy);
  if (!hash) return ok("command-policy", "no approved command lists in policy.json");
  const root = repo ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  // v070: the workspace's own allow entries may not sit under a §2 deny entry
  // (word by word, or as a character prefix in Zoo's real matcher). doctor
  // FAILs a policy with a refused entry (rulebook §8).
  let shared;
  try { shared = loadApprovedCommands(root); } catch { return warn("command-policy", "approved list unreadable", "run agent-bridge doctor from the bridge install"); }
  const wsAllow = pr.policy?.workers?.commands?.allow ?? [];
  const refused = wsAllow.map((a) => ({ a, d: refusedAllowEntry(shared, a) })).filter((x) => x.d);
  if (refused.length) {
    return fail(
      "command-policy",
      `refused workspace allow entr${refused.length === 1 ? "y" : "ies"}: ${refused.map((x) => `"${x.a}" sits under the deny "${x.d}"`).join("; ")}`,
      `a workspace may forbid more than the shared rules, never less (rulebook §8): remove or narrow the entr${refused.length === 1 ? "y" : "ies"} in ${policyFile(ws)}`
    );
  }
  const eff = effectiveCommands(shared, pr.policy?.workers?.commands);
  const effHash = createHash("sha256").update(JSON.stringify({ allow: eff.allow, deny: eff.deny })).digest("hex");
  let reg: Registry;
  try { reg = mergeHosts(loadRegistry(repo), pr.policy?.hosts); } catch { return warn("command-policy", "registry unreadable", "run agent-bridge doctor from the bridge install"); }
  const seats = [...new Set(configuredHosts(ws, reg).filter((h) => h.api === "roo-family").map((h) => h.defaultSeat))];
  const recorded = (seat: string) => {
    try { return JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", `applied-commands-${seat}.json`), "utf8")); } catch { return null; }
  };
  const pending = seats.filter((seat) => recorded(seat)?.hash !== effHash);
  // v0.7.7 round 7: right hash, not yet re-applied since this doorbell start —
  // normal until the worker's first task (or when a second window starts a
  // doorbell for the same seat). Information only; doctor has no INFO level,
  // so it is an OK with an "info:" note.
  const sinceStart = seats.filter((seat) => !pending.includes(seat) && recorded(seat)?.appliedThisStart === false);
  if (pending.length === 0) {
    const note = sinceStart.length ? `; info: not yet applied to ${sinceStart.join(", ")} since the doorbell started (normal until the worker's next task)` : "";
    return ok("command-policy", `effective list ${effHash.slice(0, 8)} applied to ${seats.join(", ") || "no roo-family seats"}${note}`);
  }
  return warn("command-policy", `effective list ${effHash.slice(0, 8)} not yet applied to ${pending.join(", ")}`, "it is applied with the next request the doorbell delivers to that seat");
}

/** The seat the doorbell preamble is built for: the policy lead if set, else the default worker seat from the registry. */
function defaultWorkerSeat(ws: string, p: Policy): string {
  if (p.lead) return p.lead;
  try {
    const reg = workspaceRegistry(ws);
    // The first roo-family entry's defaultSeat is today's default worker.
    const roo = reg.hosts.find((h) => h.api === "roo-family");
    if (roo) return roo.defaultSeat;
  } catch {
    /* no registry readable: fall through to the first seat on record */
  }
  const any = listAgents(ws)[0];
  return any ? any.name : "worker";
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

// --- #32: doorbell liveness and session-wide IPC variables -----------------

/**
 * WARN when a workspace has .agent-bridge/ but no live doorbell for an
 * installed roo-family host (#32, #84 part 2): nothing can wake that agent,
 * so requests to its seat queue forever. #84: the MCP seat record does NOT
 * count as a live doorbell — the incident's worker seat was kept alive by its
 * MCP server while the doorbell sat idle all day. Only the heartbeat record
 * the doorbell itself writes (.agent-bridge/doorbell/<seat>.json: extension
 * pid, window, timestamp) proves a live doorbell; an MCP-only seat gives a
 * WARN saying "doorbell idle".
 */
export function checkDoorbellLive(ws: string, root?: string): CheckResult {
  if (!fs.existsSync(path.join(ws, ".agent-bridge"))) return ok("doorbell", "no mailbox in this workspace; nothing to wake");
  const reg = workspaceRegistry(ws, root);
  // #57 merged design: only hosts the workspace actually recorded (init.json
  // `hosts`, else policy.json `initHosts`) are this workspace's business — not
  // every host the shipped registry knows about.
  const recorded = recordedHosts(ws) ?? [];
  const roo = reg.hosts.filter((h) => h.api === "roo-family" && recorded.includes(h.id));
  if (roo.length === 0) return ok("doorbell", "no recorded roo-family host in this workspace; no doorbell needed");
  const agents = listAgents(ws);
  const missing = roo.filter((h) => {
    const state = doorbellState(ws, h.defaultSeat, { seatAlive: agents.some((a) => a.name === h.defaultSeat && a.alive) });
    return state !== "live";
  });
  if (missing.length > 0) {
    const idleSeats = missing.filter((h) => doorbellState(ws, h.defaultSeat) !== undefined || agents.some((a) => a.name === h.defaultSeat && a.alive));
    const why = idleSeats.length > 0
      ? `doorbell idle for recorded roo-family host(s) — seat record alive but no doorbell heartbeat (an MCP-only seat cannot be woken): ${idleSeats.map((h) => `${h.id} (seat ${h.defaultSeat})`).join(", ")}`
      : `no live doorbell for recorded roo-family host(s): ${missing.map((h) => `${h.id} (seat ${h.defaultSeat})`).join(", ")}`;
    return warn(
      "doorbell",
      why,
      `open this workspace in VS Code with the Agent Bridge extension so the doorbell for ${missing.map((h) => h.defaultSeat).join(", ")} registers, or run agent-bridge doctor --fix to repair its config first`
    );
  }
  // v0.7.12 Part 4 (2026-11-11 canary): two recorded hosts can share one
  // default seat (two windows of one host) — the line then printed "zoo, zoo".
  // Each seat is reported once.
  return ok("doorbell", `doorbell seat(s) live: ${[...new Set(roo.map((h) => h.defaultSeat))].join(", ")}`);
}

/** Read a variable the way the owning session would: launchctl getenv on macOS,
 * else the process env. An explicitly passed env (a caller that knows better,
 * e.g. a test or a non-login context) is authoritative on its own. */
export function sessionEnvVar(name: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (env) return env[name];
  if (process.platform === "darwin") {
    try {
      const v = execFileSync("launchctl", ["getenv", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (v) return v;
    } catch {
      /* not set */
    }
  }
  return process.env[name];
}

/**
 * WARN when ZOO_CODE_IPC_SOCKET_PATH or ROO_CODE_IPC_SOCKET_PATH is set
 * session-wide (#32): the variable survives into every shell the host spawns,
 * so two editor sessions can end up sharing (or fighting over) one IPC socket.
 * That is the owner's machine setting; agents must not change it.
 */
export function checkIpcVars(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): CheckResult {
  const hits: string[] = [];
  for (const name of ["ZOO_CODE_IPC_SOCKET_PATH", "ROO_CODE_IPC_SOCKET_PATH"]) {
    const v = sessionEnvVar(name, env);
    if (v) hits.push(`${name}=${v}`);
  }
  if (hits.length > 0) {
    // Windows has no launchctl: there the variable is a user environment variable.
    const fix = platform === "win32"
      ? `these are set for the whole Windows user session (a user environment variable). Ask the owner to remove them (Settings → System → About → Advanced system settings → Environment Variables), then fully restart the editor, and set them per-window instead; agents must not change session settings`
      : `these are set for the whole login session (launchctl setenv on macOS). Ask the owner to unset them (launchctl unsetenv <NAME>) and set them per-window instead; agents must not change session settings`;
    return warn("ipc-vars", `session-wide: ${hits.join("; ")}`, fix);
  }
  return ok("ipc-vars", "no session-wide ZOO_CODE/ROO_CODE IPC socket variables");
}

// --- the whole doctor ------------------------------------------------------

export interface DoctorInput {
  /** Bridge install root, for version checks. */
  repo: string;
  /** Bridge home (live clone), for the updater's state file. Defaults to repo. */
  home?: string;
  /** Folders open in this VS Code window. */
  workspaceFolders: string[];
  /** The .code-workspace file path, when a multi-root workspace is open. */
  workspaceFile?: string;
  /**
   * v0.7.11 (#160, Part 1 review): the installed VSIX's OWN folder for the
   * shim-fingerprint comparison. Resolved once here (findInstalledVsixDir)
   * when the caller gives none.
   */
  installedVsixDir?: string;
  /** Environment (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /**
   * #79 fix 4: the `--version` runner for the system-tools check, injected so
   * tests never spawn a real pandoc or python3. Defaults to running
   * `<command> --version` and reading stdout (checkSystemTools' own default).
   */
  runVersion?: (command: string) => string | null;
}

export interface DoctorReport {
  checks: CheckResult[];
  anyFail: boolean;
  exitCode: number;
}

/**
 * Find the installed agent-bridge VSIX version (#43). The candidate folders
 * come from the registry (`extensionsDirs` on each host entry, `~` expanded
 * with os.homedir()) — not a hard-coded ~/.vscode list — so a Bob-only or
 * Insiders-only machine finds its install too. $VSCODE_EXTENSIONS_DIR still
 * wins. Within a folder the highest version is picked numerically, reusing
 * the updater's compareVersions (never a second comparator).
 */
export function findInstalledVsix(
  extensionsDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  repo?: string
): string | undefined {
  const best = findInstalledVsixDir(extensionsDir, env, repo);
  return best ? readVersion(path.join(best, "package.json")) : undefined;
}

/**
 * v0.7.11 (#160): the installed VSIX FOLDER (not just its version), the one
 * the shim-fingerprint comparison in checkVersions reads. The same search as
 * findInstalledVsix (which now reads its version from the folder this
 * returns, so the two can never disagree).
 *
 * An explicit extensionsDir is authoritative: when the caller names the dir,
 * only it is searched (a caller that points at one install must not have the
 * machine's other installs — $VSCODE_EXTENSIONS_DIR, registry hosts — win the
 * highest-version contest). The env/registry fallbacks run only for callers
 * that pass no dir and let doctor discover the install itself.
 */
export function findInstalledVsixDir(
  extensionsDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  repo?: string
): string | undefined {
  // The updater's own comparator (extension/updater.js), reused. Both
  // server/src (tsx) and server/build sit two levels below the bridge root,
  // so ../../extension/updater.js resolves from source and build alike.
  const { compareVersions } = require("../../extension/updater.js") as { compareVersions: (a: string, b: string) => number };
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  const expand = (d: string) => (d.startsWith("~/") ? path.join(home, d.slice(2)) : d);
  // Candidate dirs: an explicit one (exclusive — see above), or
  // $VSCODE_EXTENSIONS_DIR then every registry host's extensionsDirs.
  const dirs: string[] = [];
  if (extensionsDir) {
    dirs.push(extensionsDir);
  } else {
    if (env.VSCODE_EXTENSIONS_DIR) dirs.push(env.VSCODE_EXTENSIONS_DIR);
    try {
      for (const host of loadRegistry(repo ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")).hosts) {
        for (const d of host.extensionsDirs ?? []) dirs.push(expand(d));
      }
    } catch {
      /* no registry: only the env dirs */
    }
  }
  let best: { version: string; dir: string } | undefined;
  for (const dir of [...new Set(dirs)]) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // absent or unreadable: this host is not installed here
    }
    for (const name of names.filter((d) => /^martinsharkey\.agent-bridge-\d/.test(d))) {
      let version: string | undefined;
      try {
        version = (JSON.parse(fs.readFileSync(path.join(dir, name, "package.json"), "utf8")) as { version?: string }).version;
      } catch {
        continue;
      }
      if (!version) continue;
      if (!best || compareVersions(version, best.version) > 0) best = { version, dir: path.join(dir, name) };
    }
  }
  return best?.dir;
}

/**
 * v0.7.0 Task 1 (#31): check every seat's journal. A broken chain is a FAIL
 * (tampering); a torn last line or a write failure is a WARN (a crash mid-
 * write; the reader skips it, the next append re-chains from the last whole
 * entry).
 */
export function checkJournals(ws: string): CheckResult {
  const dir = path.join(ws, ".agent-bridge", "journal");
  let seats: string[] = [];
  try {
    seats = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -".jsonl".length));
  } catch {
    // No journal dir yet — write failures can still exist only with a dir, so
    // the same catch covers both; fall through to the failure record check.
  }
  // v0.6.9 Part 1 (brief v069-stage1-gaps): a recorded journal write failure
  // is a FAIL naming the seat, the time and the error (spec §8 says "shown by
  // doctor"; the brief sharpens it to FAIL). The journal itself stays valid —
  // the failed entry was simply never written.
  const failures = readJournalWriteFailures(ws);
  if (failures.length > 0) {
    const shown = failures.slice(-5);
    const more = failures.length - shown.length;
    return fail(
      "journals",
      `${failures.length} journal write failure(s) recorded${more > 0 ? ` (showing the last ${shown.length})` : ""}: ${shown.map((f) => `${f.seat}'s journal append failed at ${f.ts} (${f.error})`).join("; ")}`,
      `a journal append failed (disk, permissions or a broken chain); fix the cause, then delete ${path.join(dir, "write-failures.jsonl")} once acknowledged — the journal itself is intact and the failed entries were never written`
    );
  }
  if (seats.length === 0) return ok("journals", "no journals yet; nothing to check");
  const warns: string[] = [];
  for (const seat of seats) {
    const v = verifyJournal(ws, seat);
    if (!v.ok) {
      return fail("journals", `${seat}'s journal breaks at entry ${v.brokenAt} (${v.reason})`, `the journal is tamper-evident; if this is unexpected, ask the owner to inspect ${journalFile(ws, seat)}`);
    }
    if (v.torn) warns.push(`${seat}'s journal ends in a torn line (skipped by readers; a crash mid-write)`);
    if (fs.existsSync(`${journalFile(ws, seat)}.lock`)) warns.push(`${seat}'s journal lock file lingers (a writer crashed or is slow); it self-breaks after 10 s`);
  }
  if (warns.length > 0) return warn("journals", warns.join("; "), "no action needed: readers skip torn lines and locks self-break");
  return ok("journals", `${seats.length} journal(s) chain ok`);
}

// --- #153 (v0.7.12 Part 8): the audit trail ----------------------------------

/**
 * The workspace audit trail's health: a recorded audit write failure is a FAIL
 * naming the lost seq, the time and the error (the failed entry was never
 * written; its seq stays a visible gap in the chain — local tamper evidence
 * for retained records). A broken chain is a FAIL (tampering).
 */
export function checkAuditTrail(ws: string): CheckResult {
  const dir = path.join(ws, ".agent-bridge", "audit");
  // #153: a recorded audit write failure FAILs, modelled on checkJournals'
  // journal write-failure report.
  const failures = readAuditWriteFailures(ws);
  if (failures.length > 0) {
    const shown = failures.slice(-5);
    const more = failures.length - shown.length;
    return fail(
      "audit-trail",
      `${failures.length} audit write failure(s) recorded${more > 0 ? ` (showing the last ${shown.length})` : ""}: ${shown.map((f) => `audit append for seq ${f.failedSeq} failed at ${f.ts} (${f.error})`).join("; ")}`,
      `an audit append failed (disk or permissions); fix the cause, then delete ${path.join(dir, "write-failures.jsonl")} once acknowledged — the lost seq stays a gap in the chain, never silently reused`
    );
  }
  if (!fs.existsSync(auditFile(ws))) return ok("audit-trail", "no audit trail yet; nothing to check");
  const v = verifyAudit(ws);
  if (!v.ok) {
    return fail("audit-trail", `the audit chain breaks at entry ${v.brokenAt} (${v.reason})`, `the audit trail is local tamper evidence for retained records; if this is unexpected, ask the owner to inspect ${auditFile(ws)}`);
  }
  return ok("audit-trail", `${v.entries} audit entr${v.entries === 1 ? "y" : "ies"} chain ok`);
}

// --- v0.7.0 Task 12: the front end's version and last swap -----------------

/**
 * The front end's health for this workspace (spec §6): the newest runtime
 * version against the version `frontVersion` names (a mismatch WARNs — a
 * front change needs an agent restart), plus the last swap result from
 * front-state.json (a WARN names the failed release and the reason).
 * `frontVersion` is the version of the front the doctor is running beside
 * (from the repo's server/package.json, the same source frontVersion() reads).
 */
export function checkFront(ws: string, frontVersion: string): CheckResult {
  const newest = newestRuntimeRelease(ws);
  if (!newest) {
    return ok("front", "no workspace runtime yet; the front starts the core from its configured release");
  }
  const installed = path.basename(newest);
  const state = readFrontState(ws);
  const swapNote = state
    ? `last swap: ${state.result}${state.version ? ` to ${state.version}` : ""}${state.reason ? ` (${state.reason})` : ""}`
    : "no swap recorded yet";
  if (frontVersion !== installed) {
    return warn(
      "front",
      `front ${frontVersion}, runtime ${installed}; ${swapNote}`,
      `the front end (${frontVersion}) differs from the installed runtime (${installed}); a front-end change needs an agent restart — the configs point at front.js, so restarting the MCP session picks up the new front`,
    );
  }
  if (state && state.result === "WARN") {
    return warn(
      "front",
      `front ${frontVersion}; last swap FAILED${state.version ? ` to ${state.version}` : ""}${state.reason ? `: ${state.reason}` : ""}`,
      `the failed core keeps the previous one serving; the updater retries the release. ${state.reason ?? ""}`.trim(),
    );
  }
  return ok("front", `front ${frontVersion}, runtime ${installed}; ${swapNote}`);
}

// --- #103: nothing bridge-related outside the workspace ----------------------

/**
 * #93/#103 (owner, 2026-10-31: "files outside this workspace are a secure
 * breach"): every LIVE seat whose recorded server script resolves outside the
 * workspace FAILs. The seat's serverScript is written by its own heartbeat
 * (index.ts seatMeta, from its process.argv), so it names the file actually
 * running, not what a config claims.
 */
export function checkSeatServers(ws: string): CheckResult {
  const agents = listAgents(ws);
  const outside = agents.filter((a) => a.alive && a.serverScript && path.resolve(a.serverScript) !== ws && !path.resolve(a.serverScript).startsWith(ws + path.sep));
  if (outside.length > 0) {
    return fail(
      "seat-servers",
      `${outside.length} live seat(s) run bridge code from outside the workspace: ${outside.map((a) => `${a.name} (${a.serverScript})`).join(", ")}`,
      "run agent-bridge doctor --fix to point every config at <workspace>/.agent-bridge/runtime/, then restart the agents; the bridge never runs from a shared home install (#103)",
    );
  }
  return ok("seat-servers", agents.length ? `every live seat's server runs from this workspace (${agents.filter((a) => a.alive).length} live)` : "no seats registered yet");
}

/**
 * #99/#103: the updater's state, lock, staging and previous folders must live
 * under the workspace runtime; anything bridge-related beside a home install
 * FAILs. `home` is the live clone the updater runs against (DoctorInput.home),
 * and the legacy scaffolding paths are the ones updater.js itself computes for
 * a non-workspace home (`.<base>-update-state.json`, `-staging`, `-previous`
 * beside it) — reused here by name, never a second list.
 */
export function checkBridgeStatePaths(ws: string, home: string): CheckResult {
  // The updater home the DOORBELL would use for this workspace: its own
  // runtime's folder when one is installed (startUpdater), else the passed
  // `home` (a fallback the doorbell no longer takes — exactly the breach #103
  // FAILs). The CLI's own tree (DoctorInput.home when no runtime exists) is
  // not the workspace's updater; the runtime's absence is the failure.
  const newest = newestRuntimeRelease(ws);
  const resolved = path.resolve(newest ?? home);
  const inside = resolved === ws || resolved.startsWith(ws + path.sep);
  if (!inside) {
    // The updater's own home is outside the workspace: every path it writes
    // (state, lock, staging, previous) lands outside too. Name them from the
    // updater's own layout rules.
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    const strays = [
      path.join(dir, `.${base}-update-state.json`),
      path.join(dir, `.${base}-update.lock`),
      path.join(dir, `${base}-staging`),
      path.join(dir, `${base}-previous`),
    ].filter((p) => fs.existsSync(p));
    return fail(
      "bridge-state",
      `the bridge's live install is ${resolved}, outside the workspace${strays.length ? `, with state beside it: ${strays.join(", ")}` : ""}`,
      "run agent-bridge doctor --fix to install the workspace runtime and repoint every config at it; the updater's state, lock, staging and previous folders then live under <workspace>/.agent-bridge/runtime/ (#99, #103)",
    );
  }
  return ok("bridge-state", newest ? "the bridge's state and update folders live under this workspace's runtime" : "no workspace runtime yet; nothing to update outside it");
}

/**
 * #102/#103: ~/.agent-bridge is RETIRED. While it still exists doctor WARNs
 * (never deletes it — the owner removes it himself, per the ruling); the fix
 * repoints every config and process off it. `env` defaults to process.env.
 */
export function checkLegacyHome(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const home = homeFor(env, process.platform);
  const legacy = path.join(home, ".agent-bridge");
  if (fs.existsSync(legacy)) {
    return warn(
      "legacy-home",
      `a retired shared bridge install still exists at ${legacy}`,
      `run agent-bridge doctor --fix in every workspace on this machine to point its configs at its own runtime, then remove ${legacy} yourself (the bridge never deletes it)`,
    );
  }
  return ok("legacy-home", `no shared bridge install at ${legacy}`);
}

// session-memory is withdrawn from the shipped registry until v0.8.0 (owner
// ruling, 2026-10-31), so there is no python runtime to check here. The
// venv check was removed with it; v0.8.0 reinstates it with search and an
// owner-approved embedding model.

// --- #95: the default toolset and the generated GUIDE ------------------------

/**
 * The workspace's toolset (#95): the registry's DEFAULT tools (plus the
 * profile's additions) are installed, and the generated GUIDE.md exists. A
 * default tool missing from disk (an install that failed or was torn down)
 * WARNs with the fix; the board is also reported by name so `doctor --json`
 * "shows the tools" (the #95 acceptance test). A workspace that opted a
 * default tool out is OK — an explicit opt-out is a choice, not drift.
 */
export function checkToolset(ws: string, repo?: string): CheckResult {
  const home = repo ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  // Not a bridge install that ships the extension folder (a stripped test
  // root): nothing to check, exactly like checkBundles.
  if (!fs.existsSync(path.join(home, "extension", "integrations.js"))) {
    return ok("toolset", "no extension installer shipped; nothing to check");
  }
  // integrations.js is CommonJS; doctor.ts is ESM — load it through
  // createRequire (the same route the CLI uses).
  const integ = require(path.join(home, "extension", "integrations.js")) as {
    toolEntriesFor: (ws: string, catalog: any) => Array<{ id: string; path?: string }>;
  };
  let catalog: { tools?: Array<{ id: string; version?: string; default?: boolean; defaultPath?: string }> };
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(home, "registry", "tools.json"), "utf8"));
  } catch {
    return ok("toolset", "no tool catalog shipped; nothing to check");
  }
  let entries: Array<{ id: string; path?: string }> = [];
  try {
    entries = integ.toolEntriesFor(ws, catalog);
  } catch {
    entries = [];
  }
  const byId = new Map((catalog.tools ?? []).map((t) => [t.id, t]));
  const missing: string[] = [];
  const present: string[] = [];
  for (const e of entries) {
    const c = byId.get(e.id);
    if (!c) continue; // not a registry tool: the workspace's own business
    const dir = e.path ?? c.defaultPath ?? `tools/${e.id}`;
    let have: string | null = null;
    try {
      have = (JSON.parse(fs.readFileSync(path.join(ws, dir, "node_modules", e.id, "package.json"), "utf8")) as { version?: string }).version ?? null;
    } catch {
      have = null;
    }
    if (have === (c.version ?? null)) present.push(`${e.id}@${have}`);
    else missing.push(`${e.id}@${c.version ?? "?"} (found ${have ?? "nothing"} at ${dir})`);
  }
  const guide = fs.existsSync(path.join(ws, ".agent-bridge", "GUIDE.md"));
  if (missing.length > 0) {
    return warn(
      "toolset",
      `installed: ${present.join(", ") || "none"}; missing: ${missing.join(", ")}`,
      `run agent-bridge doctor --fix to install the default toolset (the board and the shared library install with it)`,
    );
  }
  const guideNote = guide ? "" : "; GUIDE.md missing";
  return ok("toolset", `installed: ${present.join(", ") || "none"}${guideNote}${guide ? "; GUIDE.md present" : ""}`);
}

// --- #79 stage 2: source-library catalogue sha256 (spec §4 test 14) ----------

/**
 * The source library's catalogue integrity for this workspace (spec §3.5
 * item 4 / §4 test 14): only when the workspace profile has the
 * `source-library` registry entry (the same opt-in that registers the
 * server — profileHasSourceLibrary), load the index and report FAIL for
 * each structured integrity record (a source file that no longer matches
 * its catalogue entry), with the fix. A workspace without the entry
 * changes nothing. `loadIndex` is injected so tests need no real profile
 * (the same injection pattern as the other checks' runners) and returns
 * the index's structured `integrity` list — doctor never parses warning
 * text (owner rules §3). Any load failure is a WARN, never a crash.
 */
export function checkSourceLibrary(ws: string, loadIndex?: (ws: string) => { integrity?: Array<{ sourceId: string; expected: string; actual: string }> }): CheckResult {
  // The opt-in is the profile's registry entry itself; its roots may still
  // be absent or skipped — that is the corpus check's business, not a FAIL.
  if (!profileHasSourceLibrary(ws)) {
    return ok("source-library", "no source-library registry entry in this workspace's profile; nothing to check");
  }
  let index: { integrity?: Array<{ sourceId: string; expected: string; actual: string }> } | undefined;
  try {
    const loader = loadIndex ?? loadCorpusIndex;
    index = loader(ws);
  } catch (err) {
    return warn("source-library", `the source library index failed to load: ${String(err)}`, "fix the load error the source-library server reports (see its warnings), then re-run doctor");
  }
  const mismatches = index?.integrity ?? [];
  if (mismatches.length > 0) {
    const ids = mismatches.map((m) => m.sourceId).join(", ");
    return fail(
      "source-library",
      `${mismatches.length} catalogue sha256 mismatch(es): ${ids}`,
      "a source file no longer matches the sha256 in its sources.json catalogue entry: re-verify the file against the edition it was retrieved from, then update its catalogue sha256 (or restore the original file) in the workspace's sources.json",
    );
  }
  return ok("source-library", "source-library catalogue sha256 checks pass");
}

// --- v0.7.10: profile registry servers registered in the host MCP configs -----

/**
 * Every entry in the workspace profile's `registry` array names a registry
 * server (registry/<id>/manifest.json) the init path writes into each host's
 * MCP config. WARN when a profile `registry` entry has NO matching entry in
 * the host MCP configs: the server the workspace opted into is not reachable
 * by any host. The manifest's `mcpId` overrides the id when present (the same
 * rule the CLI's writer uses). A workspace with no `registry` array changes
 * nothing. Config files that are absent or unreadable count as "no entry".
 */
export function checkRegistryServers(ws: string, root?: string): CheckResult {
  let profile: any;
  try {
    profile = JSON.parse(fs.readFileSync(path.join(ws, ".workspace-profile.json"), "utf8"));
  } catch {
    return ok("registry-servers", "no workspace profile; no registry servers to check");
  }
  const entries = Array.isArray(profile?.registry) ? profile.registry : [];
  const wanted = entries
    .map((e: unknown) => (typeof e === "string" ? { id: e } : (e ?? {})))
    .filter((e: { id?: unknown }) => typeof e.id === "string" && e.id !== "")
    .map((e: { id: string }) => e.id);
  if (wanted.length === 0) {
    return ok("registry-servers", "no registry servers in this workspace's profile");
  }
  // Every host config the workspace's registry knows, keyed by file path:
  // each is read once, and the entry may sit under either servers key.
  const reg = workspaceRegistry(ws, root);
  const byFile = new Map<string, HostEntry>();
  for (const h of reg.hosts) {
    if (!h.mcpConfig?.path) continue;
    if (!byFile.has(h.mcpConfig.path)) byFile.set(h.mcpConfig.path, h);
  }
  const configured = new Set<string>();
  // #175 (#174): the script path each registry entry runs, so a stale entry
  // (a runtime folder that no longer exists) is reported, not counted as OK.
  const scriptOf = new Map<string, string[]>();
  for (const [rel] of byFile) {
    let cfg: any;
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(ws, ...rel.split("/")), "utf8"));
    } catch {
      continue; // absent or unreadable: not configured there
    }
    const servers = cfg?.servers ?? cfg?.mcpServers ?? {};
    for (const name of Object.keys(servers)) {
      configured.add(name);
      const first = Array.isArray(servers[name]?.args) ? servers[name].args[0] : undefined;
      if (typeof first === "string") {
        // The CLI writer starts the script path with the host's workspace
        // variable (whatever form the host uses); it stands for this workspace.
        const resolved = first.replace(/^\$\{[^}]*\}/, ws);
        if (path.isAbsolute(resolved) && !resolved.includes("${")) scriptOf.set(name, [...(scriptOf.get(name) ?? []), resolved]);
      }
    }
  }
  // A manifest's mcpId overrides its id (the CLI writer's rule); read each
  // manifest from the bridge root (the shipped registry).
  const manifestRoot = path.join(root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), "registry");
  const namesFor = (id: string): string[] => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(manifestRoot, id, "manifest.json"), "utf8")) as { mcpId?: unknown };
      return typeof m.mcpId === "string" && m.mcpId ? [id, m.mcpId] : [id];
    } catch {
      return [id]; // unknown registry id: checked under the profile's own name
    }
  };
  const stale = wanted.flatMap((id: string) =>
    namesFor(id).flatMap((n: string) => (scriptOf.get(n) ?? []).filter((f) => !fs.existsSync(f)).map((f) => `${n} -> ${f}`)),
  );
  const missing = wanted.filter((id: string) => !namesFor(id).some((n: string) => configured.has(n)));
  // Report both problems at once, so fixing a stale entry does not reveal a
  // missing one afterwards.
  const problems: string[] = [];
  if (stale.length > 0) problems.push(`registry server entr${stale.length === 1 ? "y points" : "ies point"} at a missing file: ${stale.join(", ")}`);
  if (missing.length > 0) problems.push(`profile registry server(s) not registered in any host MCP config: ${missing.join(", ")}`);
  if (problems.length > 0) {
    return warn(
      "registry-servers",
      problems.join("; "),
      stale.length > 0 && missing.length === 0
        ? "run agent-bridge doctor --fix to rewrite the entry against the installed runtime"
        : "run agent-bridge init (or agent-bridge doctor --fix) to write the registry server entries into the host configs",
    );
  }
  return ok("registry-servers", `${wanted.length} profile registry server(s) registered in the host MCP configs: ${wanted.join(", ")}`);
}

/**
 * The agent mesh (docs/mesh.md): only for a workspace that ran `agent-bridge mesh init`
 * (no config, no row). The config must validate; Node must be new enough for the
 * post-quantum TLS group; a paired peer with no gateway running is a WARN.
 */
export function checkMesh(ws: string): CheckResult {
  const file = meshConfigFile(ws);
  let cfg: MeshConfig | null;
  try {
    cfg = loadMeshConfig(ws);
  } catch (e) {
    return fail("mesh", `the mesh config is invalid (${(e as Error).message})`, `fix or delete ${file}, then run agent-bridge mesh init`);
  }
  if (!cfg) return fail("mesh", "the mesh config is unreadable", `delete ${file}, then run agent-bridge mesh init`);
  if (!cfg.enabled) return ok("mesh", "the mesh is disabled in this workspace");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 7)) {
    return fail("mesh", `Node ${process.versions.node} cannot negotiate X25519MLKEM768; the gateway refuses to start`, "install Node 24.7 or newer");
  }
  if (cfg.peers.length === 0) return ok("mesh", `alias ${cfg.alias}; no peers paired yet`);
  const gw = gatewayRunning(ws);
  if (!gw) {
    return warn("mesh", `${cfg.peers.length} peer(s) paired (${cfg.peers.map((p) => p.alias).join(", ")}) but the gateway is not running`, "agent-bridge mesh start --detach");
  }
  const links = Object.entries(gw.links).map(([a, l]) => `${a}:${l.state}`).join(", ");
  return ok("mesh", `alias ${cfg.alias}; gateway pid ${gw.pid}; links ${links || "none"}`);
}

export function runDoctor(ws: string, input: DoctorInput): DoctorReport {
  // #79 fix 4: the system-tools check runs only for the tools the workspace's
  // profile opted into (`workspace_tools`), through the injected
  // `--version` runner — no real binary is ever spawned by a test.
  // Fix 11 (lead review, spec §3.4 about :81): a workspace with no system
  // tools opted in gets NO system-tool check at all — no OK row, nothing.
  const pins = systemToolsForWorkspace(ws, input.repo);
  const systemTools = pins.length ? checkSystemTools(pins, input.runVersion) : null;
  const checks: CheckResult[] = [
    checkEnvironment(input.env ?? process.env),
    // v0.7.11 (#160): the versions check compares the installed SHIM against
    // the repo's, not the version string — a doorbell-only release leaves the
    // VSIX version behind without a doctor FAIL. Part 1 review (2026-11-11):
    // runDoctor resolves the installed VSIX's OWN folder once, with env, and
    // hands it to checkVersions, which fingerprints it directly — the bug it
    // fixes passed the folder here and checkVersions searched INSIDE it.
    checkVersions({
      repo: input.repo,
      installedVsixDir: input.installedVsixDir ?? findInstalledVsixDir(undefined, input.env ?? process.env, input.repo),
    }),
    checkMcpConfigs(ws, input.repo),
    // #119: the runtime versions the configs and hook commands actually use.
    checkMcpConfigVersions(ws, input.repo),
    checkHooksRuntime(ws, input.repo),
    checkAlwaysAllow(ws, input.repo),
    checkSeats(ws),
    checkSeatServers(ws),
    checkBridgeStatePaths(ws, input.home ?? input.repo),
    checkLegacyHome(input.env ?? process.env),
    checkDoorbellLive(ws, input.repo),
    checkIpcVars(input.env ?? process.env),
    checkMultiRoot(ws, input.workspaceFolders, input.workspaceFile),
    checkMailboxes(ws, input.workspaceFolders, input.workspaceFile, input.repo),
    checkPolicy(ws),
    checkCommandPolicy(ws, input.repo),
    checkGitIdentity(ws, gitUserName(ws)),
    checkAsideFolders(input.home ?? input.repo),
    // v0.7.12 Part 4 (2026-11-11 canary): the updater writes its state into
    // the WORKSPACE runtime (<ws>/.agent-bridge/runtime/update-state.json,
    // updater.js runtimeStateFile) — not the home-style path below, which is
    // why doctor said "no update state recorded yet" over a live
    // updates-paused record. The runtime file wins when it exists; a legacy
    // home install keeps its beside-the-clone state file.
    checkUpdaterState(workspaceUpdaterStateFile(ws, input.home ?? input.repo)),
    checkFront(ws, serverVersion()),
    checkJournals(ws),
    // #153 (v0.7.12 Part 8): the audit trail — write failures and chain.
    checkAuditTrail(ws),
    checkBundles(ws, path.join(input.repo, "extension")),
    checkVendoredCopy(ws, input.repo),
    checkToolset(ws, input.repo),
    ...(systemTools ? [systemTools] : []),
    // v0.7.10: every profile registry server is registered in the host MCP
    // configs (init writes them; doctor WARNs when one is missing).
    checkRegistryServers(ws, input.repo),
    // #79 stage 2 (spec test 14): catalogue sha256 mismatches, only for
    // workspaces that opted in with the source-library registry entry —
    // a workspace without the entry gets NO source-library row at all
    // (the bridge lead's condition 1, like stage 1's no-pins system-tools
    // omission).
    ...(profileHasSourceLibrary(ws) ? [checkSourceLibrary(ws)] : []),
    // The agent mesh: a row only for a workspace that set it up.
    ...(fs.existsSync(meshConfigFile(ws)) ? [checkMesh(ws)] : []),
  ];
  const anyFail = checks.some((c) => c.status === "FAIL");
  return { checks, anyFail, exitCode: anyFail ? 1 : 0 };
}

// --- self-heal (v0.6.1, #32): doctor --fix repairs bridge-owned files ------

export interface RepairResult {
  /** What was repaired, one line each, human-readable. */
  repairs: string[];
  /** What could not be repaired, one line each, with the fix for the owner. */
  warns: string[];
  /** True when a repair threw; the caller decides whether that is fatal. */
  error?: string;
}

/** JSON.parse-or-null: an unreadable config counts as absent, not as a crash. */
function readJsonOrUndefined(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * `doctor --fix` (v0.6.1, #32): repair exactly the files the bridge owns,
 * through the same mergeJson path `init` uses (cli/agent-bridge.mjs:116):
 * - the agent-bridge entry in each *recorded* host's MCP config (policy.json
 *   `initHosts`); never adds hosts beyond that set, never touches other servers;
 * - `.agent-bridge/` in .gitignore (the init append, cli/agent-bridge.mjs:140-142);
 * - alwaysAllow for the bridge tools in roo-format configs;
 * - the hook files: repointed and restored through the same writer init uses
 *   (#119, the owner ruling of 2026-11-01: the bridge repairs a stale or
 *   missing hook itself — `doctor --fix` needs no --hooks gate, and the
 *   doorbell runs the same repair on activation and after an update).
 * `serverFor(hostHomeVar, hostWsVar)` builds the entry exactly as init would.
 */
export function runDoctorFix(
  ws: string,
  opts: {
    root?: string;
    /** Kept for older callers' shape; hooks are now always repaired (#119). */
    withHooks?: boolean;
    /** Builds the server entry the same way init's configFor does. */
    entryFor: (host: HostEntry) => { file: string; mutate: Record<string, any> };
    /** The init .gitignore append, reused verbatim. */
    ensureGitignore: () => boolean;
    /** v0.6.8 (M5): git rm --cached the given config paths; returns those removed. */
    untrackConfigs?: (paths: string[]) => string[];
    /** Restores every bridge hook for a host (the shared writeHostHooks writer). */
    ensureHooks?: (host: HostEntry) => void;
    /** Broadcasts `BRIDGE HEALED <what>` to the workspace's seats. */
    broadcast?: (what: string) => void;
  }
): RepairResult {
  const repairs: string[] = [];
  const warns: string[] = [];
  let error: string | undefined;
  const reg = workspaceRegistry(ws, opts.root);
  const recorded = recordedHosts(ws) ?? [];
  // v0.6.8 (M5): which tracked host configs carry an out-of-workspace
  // agent-bridge path — snapshotted BEFORE the repair regenerates them.
  const outsideBefore = new Set(
    recorded
      .map((id) => reg.hosts.find((h) => h.id === id))
      .filter((h): h is HostEntry => Boolean(h))
      .map((h) => h.mcpConfig.path)
      .filter((rel) => {
        const abs = path.join(ws, ...rel.split("/"));
        let cfg: any;
        try { cfg = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { return false; }
        const entry = cfg?.servers?.["agent-bridge"] ?? cfg?.mcpServers?.["agent-bridge"];
        if (!entry) return false;
        const script = ((entry.args ?? []) as unknown[]).find((a) => typeof a === "string" && (String(a).endsWith("front.js") || String(a).endsWith("index.js") || String(a).endsWith("agent-bridge.mjs")));
        if (typeof script !== "string") return false;
        const expanded = expandConfigPathForHost(script, ws, reg.hosts.find((h) => h.mcpConfig.path === rel)!, process.env);
        const resolved = path.resolve(expanded);
        return resolved !== ws && !resolved.startsWith(ws + path.sep);
      })
  );
  if (recorded.length === 0) {
    warns.push("no hosts recorded in .agent-bridge/policy.json (initHosts): run agent-bridge init to configure this workspace; nothing to repair");
  }
  for (const id of recorded) {
    const host = reg.hosts.find((h) => h.id === id);
    if (!host) {
      warns.push(`recorded host "${id}" is not in the registry or policy hosts; cannot repair it`);
      continue;
    }
    const { file, mutate } = opts.entryFor(host);
    const abs = path.join(ws, ...file.split("/"));
    const before = readJsonOrUndefined(abs);
    const serversKey = Object.keys(mutate)[0];
    const entryName = Object.keys(mutate[serversKey])[0];
    const existing = before?.[serversKey]?.[entryName];
    // #119: the no-downgrade guard. The entry the repair would write points at
    // the newest installed runtime (the caller's activeRuntimeVersion, the
    // same target cliFor()/serverFor() build — ensureRuntime already prefers a
    // `runtime.pin`). When the config on disk names a NEWER runtime than that
    // target, rewriting it is the #119 downgrade (a stale CLI healing the
    // workspace down to its own release): the config is left byte-identical
    // and a WARN names what was kept and why. A `runtime.pin` is the only
    // override and is applied upstream (ensureRuntime), so a pinned repair
    // still converges the config to the pinned version — including its
    // alwaysAllow — and never moves it to the newest.
    const wantedVersion = runtimeVersionInArgs(((mutate[serversKey][entryName]?.args ?? []) as unknown[]).map(String));
    if (wantedVersion && existing) {
      let pin: string | null = null;
      try {
        const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8")) as { runtime?: { pin?: string } };
        pin = pol?.runtime?.pin && /^\d+\.\d+\.\d+$/.test(pol.runtime.pin) ? pol.runtime.pin : null;
      } catch {
        /* no policy: no pin */
      }
      const haveVersion = runtimeVersionInArgs(((existing.args ?? []) as unknown[]).map(String));
      if (haveVersion && !pin && cmpVersions(haveVersion, wantedVersion) > 0) {
        // Keep the newer entry: never rewrite down.
        warns.push(`${file}: agent-bridge entry points at runtime ${haveVersion}, newer than the repair target ${wantedVersion} — left untouched; installing the runtime it names (or setting runtime.pin to ${haveVersion}) makes the repair converge (#119 no-downgrade guard)`);
        continue;
      }
    }
    let changed = false;
    if (!existing) {
      changed = true;
    } else {
      // Repair alwaysAllow / drifted args by re-merging; other servers untouched.
      changed = JSON.stringify(existing) !== JSON.stringify(mutate[serversKey][entryName]);
    }
    mergeJsonFile(abs, mutate);
    if (changed) {
      repairs.push(`${file}: agent-bridge entry restored`);
      opts.broadcast?.(file);
    }
  }
  // v0.6.8 (M5, layout spec §5): a host config tracked by git while its
  // agent-bridge entry carried a home or absolute path is regenerated (above,
  // through entryFor) and removed from the index without deleting the file.
  // The removal is committed by the workspace's lead, through its own review
  // gate — reported, never committed here.
  if (opts.untrackConfigs) {
    const tracked = recorded
      .map((id) => reg.hosts.find((h) => h.id === id))
      .filter((h): h is HostEntry => Boolean(h))
      .map((h) => h.mcpConfig.path)
      .filter((rel) => {
        if (!outsideBefore.has(rel)) {
          // The pre-fix read missed it (absent or unreadable before repair):
          // the reason to untrack is gone either way — the repair already
          // regenerated the file.
          return false;
        }
        try {
          execFileSync("git", ["-C", ws, "ls-files", "--error-unmatch", "--", rel], { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      });
    if (tracked.length > 0) {
      const removed = opts.untrackConfigs(tracked);
      if (removed.length > 0) {
        repairs.push(`${removed.join(", ")}: regenerated and removed from the git index (not deleted); the workspace's lead commits the removal through its own review gate`);
      }
    }
  }
  if (opts.ensureGitignore()) repairs.push(".gitignore: .agent-bridge/ line restored");
  // #119 (owner ruling, 2026-11-01: "The bridge changes hooks not me. I've
  // never changed a hook ever."): the repair always restores hooks — no
  // --hooks gate. A stale or missing hook is repaired, not only reported, and
  // the report names the bridge as the actor. The repair only runs where a
  // hooks writer exists (a recorded host with a hooksPath).
  for (const host of reg.hosts.filter((h) => h.hooksPath)) {
    const abs = path.join(ws, ...host.hooksPath!.split("/"));
    const before = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    opts.ensureHooks?.(host);
    if (fs.existsSync(abs) && fs.readFileSync(abs, "utf8") !== before) {
      repairs.push(`${host.hooksPath}: hooks restored (repointed to the workspace runtime CLI by the bridge)`);
    }
  }
  return { repairs, warns, error };
}

// --- #79 (spec §3.4): system registry tools ----------------------------------

export interface SystemToolPin {
  id: string;
  command: string;
  minVersion: string;
  licence?: string;
  source?: string;
}

/**
 * #79 (spec §3.4, test 10a): the version from a `--version` output's first
 * line — the first `major.minor` or `major.minor.patch` on it — or null when
 * the first line has none.
 *
 * Hand-rolled parsing, justified per the owner rules §3 (the owner approved
 * it on 2026-10-31, "Approve parsing, versions and licence reasoning"): what
 * was checked — no installed library exposes "version from a --version
 * output"; the comparator stays the updater's own compareVersions. Why it
 * falls short: version extraction from arbitrary program output is not a
 * semver parse, and the shipped floors (3.12, 3.9) may lack a patch part.
 * The extension of the vendor's own code tried: none exists to extend; this
 * reads one line and is the only new parsing in #79.
 */
export function systemToolVersion(stdout: string): string | null {
  const first = String(stdout ?? "").split(/\r?\n/, 1)[0] ?? "";
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(first);
  return m ? `${m[1]}.${m[2]}${m[3] !== undefined ? `.${m[3]}` : ""}` : null;
}

/** The shipped registry's `install: "system"` pins (registry/tools.json). */
export function systemToolPins(repo?: string): SystemToolPin[] {
  try {
    const file = path.join(repo ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), "registry", "tools.json");
    const tools = (JSON.parse(fs.readFileSync(file, "utf8")) as { tools?: Array<Record<string, unknown>> }).tools ?? [];
    return tools.filter((t) => t.install === "system").map((t) => ({
      id: String(t.id),
      command: String(t.command ?? t.id),
      minVersion: String(t.minVersion ?? "0.0.0"),
      licence: t.licence === undefined ? undefined : String(t.licence),
      source: t.source === undefined ? undefined : String(t.source),
    }));
  } catch {
    return [];
  }
}

/**
 * #79 (spec §3.4, fix 4): only the system tools the workspace's profile lists
 * under `workspace_tools` are checked — not every shipped pin in every
 * workspace. A workspace that lists none gets NO system-tool check at all
 * (fix 11: runDoctor omits the check, rather than reporting an OK "no system
 * tools pinned").
 */
export function systemToolsForWorkspace(ws: string, repo?: string): SystemToolPin[] {
  let profile: any = {};
  try {
    profile = JSON.parse(fs.readFileSync(path.join(ws, ".workspace-profile.json"), "utf8"));
  } catch {
    return [];
  }
  const listed = new Set(
    (Array.isArray(profile.workspace_tools) ? profile.workspace_tools : [])
      .map((t: unknown) => (typeof t === "string" ? { id: t } : (t as any)))
      .filter((t: any) => t && t.id && t.optOut !== true)
      .map((t: any) => String(t.id)),
  );
  if (listed.size === 0) return [];
  return systemToolPins(repo).filter((p) => listed.has(p.id));
}

/**
 * #79 (spec §3.4, test 10): check every `install: "system"` registry pin.
 * `runVersion(command)` returns the tool's `--version` stdout (injected in
 * tests; the default runs `<command> --version` and reads stdout, treating a
 * non-zero exit as a missing tool). The comparison reuses the updater's
 * compareVersions (extension/updater.js) — never a second comparator. OK at
 * or above minVersion; WARN below it or when the tool is missing, with the
 * pin's source URL in the fix. The bridge never installs a system tool.
 * A compareVersions THROW is reported as an error in the detail, never as
 * "below the pin" (fix 9); source URLs are matched to warnings by exact id
 * (fix 9).
 */
export function checkSystemTools(
  pins: SystemToolPin[],
  runVersion: (command: string) => string | null = (command) => {
    try {
      return execFileSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 });
    } catch {
      return null;
    }
  }
): CheckResult {
  const { compareVersions } = require("../../extension/updater.js") as { compareVersions: (a: string, b: string) => number };
  // The updater's comparator takes strict major.minor.patch; the pins' floors
  // and the tools' --version output may be two-part. Pad with .0 before
  // comparing — the comparator itself stays the updater's, never a new one.
  const pad3 = (v: string): string => `${v}.0.0`.split(".").slice(0, 3).join(".");
  const oks: string[] = [];
  const warns: string[] = [];
  // Fix 9: track the ids that warned, so each source URL is matched by exact
  // id, not by a startsWith on the warning text.
  const warnedIds = new Set<string>();
  for (const pin of pins) {
    let out: string | null;
    try { out = runVersion(pin.command); } catch { out = null; }
    if (out === null || out === undefined) {
      warns.push(`${pin.id}: not found on this machine`);
      warnedIds.add(pin.id);
      continue;
    }
    const version = systemToolVersion(out);
    if (!version) {
      warns.push(`${pin.id}: no version in \`${pin.command} --version\` output`);
      warnedIds.add(pin.id);
      continue;
    }
    let below = false;
    let threw: string | null = null;
    try {
      below = compareVersions(pad3(version), pad3(pin.minVersion)) < 0;
    } catch (e) {
      // A comparator throw is an error, not "below the pin" (fix 9).
      threw = String((e as Error)?.message ?? e);
    }
    if (threw !== null) {
      warns.push(`${pin.id}: could not compare ${version} with ${pin.minVersion}: ${threw}`);
      warnedIds.add(pin.id);
    } else if (below) {
      warns.push(`${pin.id} ${version} is below the pinned ${pin.minVersion}`);
      warnedIds.add(pin.id);
    } else {
      oks.push(`${pin.id} ${version} (>= ${pin.minVersion})`);
    }
  }
  if (warns.length > 0) {
    const sources = pins
      .filter((p) => warnedIds.has(p.id))
      .map((p) => `${p.id}: ${p.source ?? "see registry/tools.json"}`)
      .join("; ");
    return warn(
      "system-tools",
      warns.join("; "),
      `install or upgrade these tools yourself from the registry pins' sources: ${sources}`,
    );
  }
  return ok("system-tools", oks.join(", "));
}

// --- v0.6.6: bundles check ---------------------------------------------------

/**
 * The bundles the workspace opted into (owner's decision, 2026-10-30), and
 * the state of each one. A file, mode or config key the owner deleted is
 * respected — never reinstalled — and reported here as WARN so the owner
 * knows the install is no longer whole. An untouched install gives OK; a
 * workspace with no opt-in gives OK too (nothing is expected).
 */
export function checkBundles(ws: string, extensionRoot: string): CheckResult {
  const installer = path.join(extensionRoot, "integrations.js");
  if (!fs.existsSync(installer)) {
    // Not a bridge install that ships the extension folder (e.g. a stripped
    // test root): nothing to check.
    return ok("bundles", "no extension installer shipped; nothing to check");
  }
  const integ = require(installer) as {
    installBundle: (o: any) => { actions: Array<{ item: string; result: string }> };
    pickBundle: (root: string, host: string, version: string | null) => string | null;
    profileBundles: (ws: string, o?: any) => string[] | null;
  };
  const bundlesRoot = path.join(extensionRoot, "integrations");
  if (!fs.existsSync(bundlesRoot)) {
    return ok("bundles", "no bundles shipped with this install; nothing to check");
  }
  const optedIn = integ.profileBundles(ws) ?? [];
  const deleted: string[] = [];
  const held: string[] = [];
  const skipped: string[] = [];
  const noValidator: string[] = [];
  for (const host of optedIn) {
    const bundleDir = integ.pickBundle(bundlesRoot, host, null);
    if (!bundleDir) continue;
    // The dry check: installBundle never rewrites a deleted item (it reports
    // it), so running it here is read-only for the owner's deletions.
    // #79 fix 2: NO validatePolicy is injected here, so (fix 1) policyKeys
    // write nothing and are reported `skipped` — doctor NEVER writes
    // policy.json. Doctor itself never has a validator, so a skip whose
    // error is exactly "no validator" is EXPECTED here and informational
    // (fix 3): the policy part is applied by the install path, not doctor.
    // WARN on deleted, held-for-owner, and skipped with any OTHER error.
    // Fix 2 (lead review): a throw from installBundle becomes a FAIL check
    // with the error text, never a doctor crash.
    let r: { actions: Array<{ item: string; result: string; error?: string }> };
    try {
      r = integ.installBundle({ ws, bundleDir, host, optIn: true });
    } catch (e) {
      return fail(
        "bundles",
        `checking ${host} threw: ${String((e as Error)?.message ?? e)}`,
        "run agent-bridge init to reinstall the bundle, or inspect .agent-bridge/integrations/ by hand",
      );
    }
    for (const a of r.actions) {
      if (a.result === "deleted") deleted.push(`${host}: ${a.item}`);
      else if (a.result === "held-for-owner") held.push(`${host}: ${a.item}`);
      else if (a.result === "skipped" && a.item.includes("policy.json")) {
        if ((a.error ?? "") === "no validator") noValidator.push(`${host}: ${a.item}`);
        else skipped.push(`${host}: ${a.item}${a.error ? ` (${a.error})` : ""}`);
      }
    }
  }
  const attention = [...deleted, ...held, ...skipped];
  if (attention.length) {
    const bits: string[] = [];
    if (deleted.length) bits.push(`deleted by the owner, left as-is: ${deleted.join("; ")}`);
    if (held.length) bits.push(`held for the owner: ${held.join("; ")}`);
    if (skipped.length) bits.push(`skipped (policy.json untouched): ${skipped.join("; ")}`);
    return warn(
      "bundles",
      bits.join("; "),
      "these items are not applied: deletions are the owner's, held items loosen a rule and wait for the owner, and the skipped policy keys failed their check. Restore or edit them yourself (or remove the bundle from .workspace-profile.json) if you want them back",
    );
  }
  const info = noValidator.length
    ? ` (policy keys checked informationally by the install path, not doctor: ${noValidator.join("; ")})`
    : "";
  return ok("bundles", optedIn.length ? `opted-in bundles intact: ${optedIn.join(", ")}${info}` : "no bundles opted in");
}

// --- v0.6.8 Part 3: a vendored bridge copy committed in the workspace tree ---

/**
 * A vendored bridge copy: <ws>/agent-bridge/ (or <ws>/bridge/, <ws>/.agent-bridge-vendored/)
 * holding a package.json named agent-bridge, while the workspace's own runtime
 * lives at .agent-bridge/runtime/. WARN: it is the workspace lead's call to
 * remove a committed folder, never the bridge's (its own review gate).
 */
export function checkVendoredCopy(ws: string, repo?: string): CheckResult {
  const runtimeMarker = path.join(ws, ".agent-bridge", "runtime");
  for (const dir of ["agent-bridge", "bridge", "agent-bridge-vendored"]) {
    const pkg = path.join(ws, dir, "package.json");
    let name: string | undefined;
    try {
      name = (JSON.parse(fs.readFileSync(pkg, "utf8")) as { name?: string }).name;
    } catch {
      continue;
    }
    if (name !== "agent-bridge") continue;
    // Only a copy OUTSIDE the bridge's own runtime counts: .agent-bridge/runtime/
    // legitimately holds the same package name.
    const vendored = path.join(ws, dir);
    if (runtimeMarker.startsWith(vendored + path.sep)) continue;
    return warn(
      "vendored-copy",
      `${dir}/ is a vendored agent-bridge copy (version ${(JSON.parse(fs.readFileSync(pkg, "utf8")) as { version?: string }).version ?? "unknown"}) committed in this workspace's tree`,
      `run agent-bridge doctor --fix to install the workspace runtime and repoint the configs; the vendored folder itself is the workspace lead's to remove, through its own review gate`,
    );
  }
  return ok("vendored-copy", "no vendored bridge copy in this workspace");
}

/** The mergeJson from cli/agent-bridge.mjs, as a local: merge, never overwrite other keys. */
function mergeJsonFile(file: string, mutate: Record<string, any>): void {
  let data: any = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* absent or unreadable: start fresh */
  }
  for (const [section, servers] of Object.entries(mutate)) {
    data[section] ??= {};
    for (const [name, entry] of Object.entries(servers)) data[section][name] = entry;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

// --- updater state (E, #30): the updater's own state file, read from the bridge's data ---

/** The updater's state file path for a bridge home (next to the live clone, never in a workspace). */
export function updaterStateFile(home: string): string {
  return path.join(path.dirname(path.resolve(home)), `.${path.basename(path.resolve(home))}-update-state.json`);
}

/**
 * v0.7.12 Part 4: the state file doctor's updater check reads for a workspace.
 * The updater (extension/updater.js runtimeStateFile) writes
 * <ws>/.agent-bridge/runtime/update-state.json once a workspace runtime
 * exists; only a legacy home install keeps its state beside the live clone
 * (updaterStateFile). The runtime file wins whenever it is there.
 */
export function workspaceUpdaterStateFile(ws: string, home: string): string {
  const runtime = path.join(ws, ".agent-bridge", "runtime", "update-state.json");
  if (fs.existsSync(runtime)) return runtime;
  return updaterStateFile(home);
}

export interface UpdaterState {
  at?: string;
  result?: string;
  status?: string;
  version?: string;
  reason?: string;
  /** #69: the branch a diverged install's local changes were archived on. */
  archiveBranch?: string;
}

/**
 * v0.7.0 Part 2 (#54): how many aside folders (renamed-aside staging copies
 * the updater could not delete, e.g. a Windows EPERM lock) sit next to the
 * live install. OK when none; WARN with the count when any survive — they are
 * bounded (oldest swept first, at most the configured limit) but each one is
 * disk the owner may want back once the lock is gone.
 */
export function checkAsideFolders(home: string): CheckResult {
  // The updater's asideFolders is reused (never a second lister). Both
  // server/src (tsx) and server/build sit two levels below the bridge root.
  const { asideFolders } = require("../../extension/updater.js") as { asideFolders: (parent: string, base: string) => string[] };
  const resolved = path.resolve(home);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  const stagingBase = `${base}-staging`;
  const asides = [...asideFolders(parent, stagingBase), ...asideFolders(parent, base)];
  if (asides.length === 0) return ok("asides", "no renamed-aside update folders");
  return warn(
    "asides",
    `${asides.length} renamed-aside update folder(s) next to ${base} (a Windows lock kept them from being deleted; the updater sweeps the oldest and keeps at most the configured limit)`,
    `once no process holds them, they are swept on the next update check; to reclaim the disk now, close editors and run: remove ${path.join(parent, stagingBase + "-aside-*")} and ${path.join(parent, base + "-aside-*")}`,
  );
}

/**
 * The last self-update result, recorded by the updater under the bridge's own data.
 * OK when the last check updated cleanly (or no state exists yet); WARN with the
 * reason and what fixes it when the last check failed or was deferred.
 */
export function checkUpdaterState(file: string): CheckResult {
  let st: UpdaterState | null = null;
  try {
    st = JSON.parse(fs.readFileSync(file, "utf8")) as UpdaterState;
  } catch (e: unknown) {
    // Absent: no check has written one yet. Present but unreadable: WARN.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return ok("updater", "no update state recorded yet (no check has run or none wrote state)");
    }
    return warn("updater", `unreadable update state in ${path.basename(file)}`, `delete ${file}; the next update check rewrites it`);
  }
  if (!st || !st.result || !st.status) {
    return warn("updater", `unreadable update state in ${path.basename(file)}`, `delete ${file}; the next update check rewrites it`);
  }
  const when = st.at ? ` at ${st.at}` : "";
  // #80: a check skipped because another live process held the update lock is a
  // normal state, not a failure — OK, never WARN. Checked before the generic
  // OK path so its clearer wording wins.
  if (st.status === "skipped-locked") {
    return ok("updater", `last check: skipped, another live process held the update lock${st.version ? ` while on ${st.version}` : ""}${when}; the next check runs after the other window finishes`);
  }
  if (st.result === "OK") {
    // #69: an update that archived a diverged live install still WARNs, naming
    // the archive branch the local changes are kept on (never deleted).
    if (st.archiveBranch) {
      return warn(
        "updater",
        `last check: ${st.status}${st.version ? ` to ${st.version}` : ""}${when}: the live install had local changes; they were archived on branch ${st.archiveBranch} and the install was reset`,
        `the archived work is on branch ${st.archiveBranch} in the live clone; it is never deleted. Re-apply anything still needed by hand`,
      );
    }
    return ok("updater", `last check: ${st.status}${st.version ? ` to ${st.version}` : ""}${when}`);
  }
  const reason = st.reason || st.status;
  return warn(
    "updater",
    `last check: ${st.status}${st.version ? ` on ${st.version}` : ""}${when}: ${reason}`,
    `the updater retries by itself (1, 2, 5, 15 min backoff, then every 6 h); if it keeps failing, run agent-bridge doctor after fixing: ${reason}`
  );
}
