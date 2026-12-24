#!/usr/bin/env node
// agent-bridge CLI — talk to the workspace mailbox from a shell (e.g. Claude Code's Bash tool),
// and set a workspace up for the bridge.
//
//   agent-bridge init [workspace] [--hosts id,id] write host config into a workspace
//     --workspace-name <name> --handle <seat>=<handle> ...   also write/update .agent-bridge/policy.json
//   agent-bridge ask <to> <text|file|-> [secs]   send and wait for the reply (exit 5 on timeout; alerts go to stderr)
//   agent-bridge wait <messageId> [secs]         resume waiting for the reply to a request (exit 5 on timeout)
//   agent-bridge send <to> <text|file|->
//   agent-bridge cancel <messageId> [reason]     cancel a request (as AGENT_BRIDGE_NAME, or the human seat without it)
//   agent-bridge inbox                            unread messages for me (marks them read)
//   agent-bridge watch                            exit when an unsolicited message arrives (for background use)
//   agent-bridge agents | transcript [n] | session-start
//   agent-bridge audit verify | audit tail [n]   check or read the hash-chained audit trail
//
// Identity: $AGENT_BRIDGE_NAME (required; no default).
// Workspace: --workspace <dir>, else $CLAUDE_PROJECT_DIR, else git top-level, else cwd.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const requireCjs = createRequire(import.meta.url);

// #57: a folder that was never set up is a usage error, not a crash: say so in
// one line and exit 1. Anything else keeps its stack trace.
process.on("uncaughtException", (e) => {
  if (e && e.code === "AGENT_BRIDGE_NOT_INITIALISED") console.error(`agent-bridge: ${e.message}`);
  else console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});

const HOME_DIR = path.resolve(process.env.AGENT_BRIDGE_HOME || path.dirname(fileURLToPath(import.meta.url)) + "/..");
const argv = process.argv.slice(2);
const wsFlag = argv.indexOf("--workspace");
const explicitWs = wsFlag >= 0 ? argv.splice(wsFlag, 2)[1] : undefined;
// Mesh: --peer <alias> sends status / agents / transcript / update-check to a paired workspace.
const peerFlag = argv.indexOf("--peer");
const explicitPeer = peerFlag >= 0 ? argv.splice(peerFlag, 2)[1] : undefined;
const [cmd, a1, a2, a3] = argv;

function workspace() {
  if (explicitWs) return path.resolve(explicitWs);
  if (process.env.CLAUDE_PROJECT_DIR) return path.resolve(process.env.CLAUDE_PROJECT_DIR);
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.cwd();
  }
}
// No default seat: the CLI cannot see an MCP handshake, so it cannot discover
// who it is. Guessing here is how a caller silently sends as another agent.
const me = process.env.AGENT_BRIDGE_NAME || "";
const requireMe = () => {
  if (!me) {
    console.error("agent-bridge: set AGENT_BRIDGE_NAME to your seat (e.g. AGENT_BRIDGE_NAME=<your-seat>) — refusing to guess.");
    process.exit(2);
  }
  return me;
};
const out = (x) => console.log(JSON.stringify(x, null, 2));
// #182: the words after a command's N positional arguments, as an array —
// `decide <id> <decision> <hash> [reason...]` has N=4 (the command word
// counts as the first positional). --workspace is already spliced out of
// argv above, so callers never see it. Join for a single trailing string;
// interrupt also splits the result on `--` for its next instruction.
const trailing = (n) => argv.slice(n);
const body = (src) => (src === "-" ? fs.readFileSync(0, "utf8") : fs.existsSync(src) ? fs.readFileSync(src, "utf8") : src);

// v0.6.8 (#53, spec 2026-10-25 §11; layout spec 2026-10-29 §3 rule 3): one
// bridge copy per workspace. The runtime install lives at
// <workspace>/.agent-bridge/runtime/<version>/, and every path written into a
// host config or hook is workspace-relative through that host's OWN variable:
// ${workspaceFolder} for roo/vscode/bob formats (corpora/vendor/zoo-code
// observed; docs/vendor/vscode/mcp-configuration.md:104; agenticsquadtemplate
// .bob/mcp.json), ${CLAUDE_PROJECT_DIR} for claude-code (corpora/vendor/
// claude-code/hooks.md:593, mcp.md:119 — set on stdio MCP servers and hooks
// alike; a `:-` default is required in .mcp.json command/args per mcp.md:123).
// No absolute or home paths anywhere in the generated config.
// Always '/', whatever the platform: the config is read on macOS and Windows
// alike, and Node accepts '/' on Windows (a '\' written on Windows cannot be
// resolved on a Mac).
const RUNTIME_VERSION = JSON.parse(fs.readFileSync(path.join(HOME_DIR, "package.json"), "utf8")).version;
// The runtime version the current repair targets: the workspace's own
// runtime when one exists (v0.6.8 M1 migration keeps the installed release),
// else this CLI's version. Set by ensureRuntime before configs regenerate.
let activeRuntimeVersion = RUNTIME_VERSION;
// v0.7.0 Task 12 (#31): the entry every MCP config points at is the FRONT
// (server/build/front.js), not the core's index.js. The front owns the
// agent's connection and swaps the core beneath it without dropping the
// agent; a config pointing at index.js is migrated by the self-heal repair.
// A runtime that does not ship front.js yet (a pre-0.7 release kept by the
// v0.6.8 migration) keeps index.js — the writer never points at a file the
// runtime does not have. The workspace whose runtime the entry targets is
// set by the command handlers (init / doctor --fix / session-start) before
// any config is written; without one, the CLI's own tree decides.
let configTargetWs = null;
const frontJsShipped = () =>
  fs.existsSync(
    path.join(
      configTargetWs ?? HOME_DIR,
      ".agent-bridge",
      "runtime",
      activeRuntimeVersion,
      "server",
      "build",
      "front.js",
    ),
  );
// The server path written for a host, using that host's own workspace variable.
const serverFor = (homeVar, wsVar) =>
  `${wsVar ?? "${workspaceFolder}"}/.agent-bridge/runtime/${activeRuntimeVersion}/server/build/${frontJsShipped() ? "front" : "index"}.js`;
// The environment the front needs: its workspace (to watch the runtime and
// record swap state). Passed as --front-workspace after the script.
const FRONT_WS_FLAG = "--front-workspace";
// The CLI path written into hooks, workspace-relative.
const cliFor = (wsVar) => `${wsVar ?? "${CLAUDE_PROJECT_DIR:-.}"}/.agent-bridge/runtime/${activeRuntimeVersion}/cli/agent-bridge.mjs`;

// #119: the runtimes installed in a workspace, NEWEST-first (the updater's
// own comparator, never a second one), plus the policy `runtime.pin` when it
// names one of them. One helper for init, the self-heal and the hook writer:
// every config or hook the bridge writes points at the newest installed
// runtime, and only a pin holds an older one.
const installedRuntimes = (wsDir) => {
  try {
    const cmp = requireCjs(path.join(HOME_DIR, "extension", "updater.js")).compareVersions;
    const pin = (() => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(wsDir, ".agent-bridge", "policy.json"), "utf8"));
        return typeof p?.runtime?.pin === "string" ? p.runtime.pin : null;
      } catch { return null; }
    })();
    const root = path.join(wsDir, ".agent-bridge", "runtime");
    const list = fs.readdirSync(root)
      .map((d) => ({ d, pkg: (() => { try { return JSON.parse(fs.readFileSync(path.join(root, d, "package.json"), "utf8")); } catch { return null; } })() }))
      .filter((x) => x.pkg && x.pkg.name === "agent-bridge" && typeof x.pkg.version === "string" && x.d !== "staging" && x.d !== "previous")
      .sort((a, b) => cmp(b.pkg.version, a.pkg.version));
    return { versions: list.map((x) => x.pkg.version), pin: pin && list.some((x) => x.pkg.version === pin) ? pin : null };
  } catch {
    return { versions: [], pin: null };
  }
};

// #119: the runtime version a config entry names through a
// /runtime/<version>/ segment, when it names one.
const entryRuntimeVersion = (entry) => {
  for (const a of entry?.args ?? []) {
    const m = /\/runtime\/(\d+\.\d+\.\d+)\//.exec(String(a));
    if (m) return m[1];
  }
  return null;
};

// v0.6.9 Part 4 (brief v069-stage1-gaps): every hook event the bridge
// installs for a host with a hooksPath, and the one writer that installs
// them — used by BOTH init (by default) and doctor --fix, so the two
// can never drift again (the Part-4 review found --hooks restoring only
// SessionStart while init wrote all four). Claude Code's hooks substitute
// ${CLAUDE_PROJECT_DIR} (corpora/vendor/claude-code/hooks.md:593); bob hooks
// run from the task working directory with no path variable (corpora/vendor/
// ibm-bob lifecycle-hooks.md "Command details"), so they get a plain
// relative path. Workspace scope only.
const HOOK_EVENTS = ["SessionStart", "PostToolUse", "UserPromptSubmit", "Stop"];

function writeHostHooks(wsDir, host) {
  const hookCliFor = (h) => (h.api === "claude-code-hooks" ? cliFor("${CLAUDE_PROJECT_DIR}") : cliFor("."));
  // #119: the hook command must be the WORKSPACE RUNTIME CLI. A hook file can
  // already hold an agent-bridge command from an older write — a stale home
  // copy (0.6.1), an older runtime — and the host runs EVERY command in the
  // file, so appending a correct one leaves the stale CLI healing the
  // workspace with old code (the #119 downgrade). The writer therefore
  // replaces every agent-bridge hook command, keeping the host's own hooks
  // (any command that is not ours) byte-for-byte.
  // #119 follow-up (2026-11-01): the predicate is the SAME ONE doctor's
  // hooks-runtime checker uses (server/src/hook-command.ts, loaded from the
  // built server like every other server module): a quoted stale path
  // (node "$HOME/.agent-bridge/cli/agent-bridge.mjs" session-start) had the
  // checker FAIL it while this writer left it in place next to the new
  // runtime hook — the checker and the writer can never drift again.
  const isBridgeHook = (() => {
    let cached = null;
    return (command) => {
      if (!cached) {
        try {
          cached = requireCjs(path.join(HOME_DIR, "server", "build", "hook-command.js")).isAgentBridgeHookCommand;
        } catch {
          // No built server in this install: the same predicate, inline, so
          // the writer never loses its guard (the checker owns the shared
          // module; this fallback is the identical expression).
          cached = (c) => typeof c === "string" && /node\s+(?:"[^"]*agent-bridge(?:\.mjs)?"|\S*agent-bridge(?:\.mjs)?)\s+(?:session-start|journal-hook)\b/.test(c);
        }
      }
      return cached(command);
    };
  })();
  mergeJson(path.join(wsDir, ...host.hooksPath.split("/")), (d) => {
    d.hooks ??= {};
    for (const ev of Object.keys(d.hooks)) {
      d.hooks[ev] = d.hooks[ev]
        .map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isBridgeHook(h?.command)) } : g))
        .filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
    }
    // SessionStart reports bridge state and re-arms the watcher.
    const command = `node ${hookCliFor(host)} session-start`;
    d.hooks.SessionStart ??= [];
    if (!d.hooks.SessionStart.some((g) => (g.hooks ?? []).some((h) => h.command === command))) {
      d.hooks.SessionStart.push({ hooks: [{ type: "command", command, timeout: 10 }] });
    }
    // The journal hooks (v0.7.0): the same stdin-JSON payload shape the
    // SessionStart hook receives.
    const jcommand = `node ${hookCliFor(host)} journal-hook`;
    for (const ev of ["PostToolUse", "UserPromptSubmit", "Stop"]) {
      d.hooks[ev] ??= [];
      if (!d.hooks[ev].some((g) => (g.hooks ?? []).some((h) => h.command === jcommand))) {
        d.hooks[ev].push({ hooks: [{ type: "command", command: jcommand, timeout: 10 }] });
      }
    }
  });
}

function mergeJson(file, mutate) {
  let data = {};
  if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(data);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

/** The workspace's registry: shipped entries plus policy `hosts` overrides. */
async function registryFor(ws) {
  const hosts = await import(pathToFileURL(path.join(HOME_DIR, "server/build/hosts.js")).href);
  const policy = await import(pathToFileURL(path.join(HOME_DIR, "server/build/policy.js")).href);
  const pr = policy.loadPolicy(ws);
  return hosts.mergeHosts(hosts.loadRegistry(HOME_DIR), pr.error ? undefined : pr.policy?.hosts);
}

// The shared tool list, defined once in server/src/hosts.ts (#42): the server
// registers exactly these tools, so init must write exactly these into
// alwaysAllow — never a second copy here (that is how `cancel` went missing).
const hostsTools = (await import(pathToFileURL(path.join(HOME_DIR, "server/build/hosts.js")).href)).toolsList;

/** The agent-bridge server entry for one host, in that host's own config shape. */
function configFor(host) {
  const tools = hostsTools();
  const wsVar = host.mcpConfig.workspaceVar ?? null;
  // v0.6.8: claude-code has no workspaceVar in the registry but understands
  // ${CLAUDE_PROJECT_DIR:-.} in .mcp.json (mcp.md:119,123).
  const entryVar = wsVar ?? "${CLAUDE_PROJECT_DIR:-.}";
  const entry = { command: "node", args: [serverFor(host.mcpConfig.homeVar ?? "${HOME}", entryVar)] };
  // #103 (owner, 2026-10-31): every host gets an explicit --workspace with its
  // own variable, claude-code included — with none, the server's workspace
  // depends on the inherited environment. Same code path for every host.
  entry.args.push("--workspace", entryVar);
  // v0.7.0: the front (not the core) reads this flag — it names the workspace
  // whose runtime the front watches for a new release. The core's own
  // --workspace flag is gone with index.js: the front resolves the core's
  // workspace from the release folder itself, so the flag is not double-purposed.
  entry.args.push(FRONT_WS_FLAG, entryVar);
  if (host.mcpConfig.format === "roo") entry.timeout = 3600;
  if (host.mcpConfig.alwaysAllowKey) entry[host.mcpConfig.alwaysAllowKey] = tools;
  const section = host.mcpConfig.format === "vscode" ? "servers" : "mcpServers";
  return { file: host.mcpConfig.path, mutate: { [section]: { "agent-bridge": entry } } };
}

// Legacy default when --hosts is not given and nothing is detected: today's hosts.
const DEFAULT_INIT_HOSTS = ["claude-code", "zoo"];

/** Synchronous registry read for session-start's example seat. */
function registryForSync(ws) {
  // createRequire is unavailable in ESM top-level scope of this file? It is: use it.
  const reg = JSON.parse(fs.readFileSync(path.join(HOME_DIR, "hosts", "registry.json"), "utf8"));
  let extra = [];
  try {
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    if (Array.isArray(pol.hosts)) extra = pol.hosts;
  } catch { /* no policy */ }
  const byId = new Map(reg.hosts.map((h) => [h.id, h]));
  for (const h of extra) if (h && typeof h.id === "string") byId.set(h.id, h);
  return { hosts: [...byId.values()] };
}

/**
 * v0.7.10: write the profile's registry servers (registry/<id>/manifest.json)
 * into every given host's MCP config — the same writer for init and the
 * doctor --fix self-heal, so the two can never drift (the writeHostHooks
 * pattern). Source travels with the bridge release; data stays under the
 * workspace. The manifest's startArgs may be an array of strings or a single
 * whitespace-separated string (the shape v0.7.9 shipped): both are accepted,
 * the string by splitting on whitespace. Only ENOENT on the manifest is an
 * unknown registry id (the workspace's own business, silently skipped); any
 * other error is printed once, naming the registry id, and never swallowed.
 */
function writeProfileRegistryServers(ws, hosts) {
  let profile = null;
  try {
    profile = JSON.parse(fs.readFileSync(path.join(ws, ".workspace-profile.json"), "utf8"));
  } catch { /* no profile: no registry servers */ }
  const wanted = profile?.registry ?? [];
  if (!Array.isArray(wanted) || wanted.length === 0) return;
  // Resolve and validate each manifest ONCE, before the host loop, so a
  // malformed manifest is reported exactly once (not once per host) and the
  // per-host loop only writes already-resolved entries.
  const resolved = [];
  for (const r of wanted) {
    // One rule for a registry entry, matching doctor's checkRegistryServers:
    // a plain string ("source-library") or {id}. Skipping only strings here
    // gave a WARN that --fix could never clear.
    const id = typeof r === "string" ? r : r?.id;
    if (typeof id !== "string" || !id) continue;
    const manifestPath = path.join(HOME_DIR, "registry", id, "manifest.json");
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      // Type checks BEFORE anything is built from the fields: `src` below is
      // built from manifest.source only after source is known to be a string.
      if (typeof manifest.source !== "string" || !manifest.source) throw new TypeError("source is not a string");
      const rawArgs = typeof manifest.startArgs === "string"
        ? manifest.startArgs.split(/\s+/).filter(Boolean)
        : (manifest.startArgs ?? []);
      if (!Array.isArray(rawArgs)) throw new TypeError(`startArgs is neither a string nor an array (got ${typeof manifest.startArgs})`);
      resolved.push({ mcpId: manifest.mcpId ?? id, runtime: manifest.runtime, source: manifest.source, rawArgs });
    } catch (e) {
      // Only ENOENT on the manifest is an unknown registry id: the
      // workspace's own business, silently skipped. Any other error
      // (a malformed manifest field, unreadable JSON) is printed once
      // naming the registry id, and never swallowed.
      if (e && e.code === "ENOENT") continue;
      console.error(`agent-bridge: registry server "${id}" could not be registered: ${e && e.message ? e.message : e}`);
    }
  }
  if (resolved.length === 0) return;
  for (const host of hosts) {
    const { file } = configFor(host);
    mergeJson(path.join(ws, ...file.split("/")), (d) => {
      const section = host.mcpConfig.format === "vscode" ? "servers" : "mcpServers";
      d[section] ??= {};
      const wsVar = host.mcpConfig.workspaceVar ?? "${CLAUDE_PROJECT_DIR:-.}";
      for (const m of resolved) {
        // The registry server travels with the bridge release: its source
        // is reached through the workspace runtime (layout spec §3 rule 2),
        // the same runtime version the agent-bridge entry uses (pin or newest
        // installed), never the CLI's own version.
        const src = `${wsVar}/.agent-bridge/runtime/${activeRuntimeVersion}/${m.source}`;
        // #184: set only command and args on the entry, creating it when
        // missing, so fields an owner or host added (e.g. a .roo alwaysAllow
        // list) survive init and doctor --fix. Whole-entry assignment here
        // dropped them. An entry that is not a plain object (a string, an
        // array, null) has no fields to keep and is replaced.
        const cur = d[section][m.mcpId];
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) d[section][m.mcpId] = {};
        d[section][m.mcpId].command = m.runtime === "python3" ? "python3" : "node";
        d[section][m.mcpId].args = [src, ...m.rawArgs.map((a) => String(a).replace("${workspace}", wsVar))];
      }
    });
  }
}

async function init(ws, opts = {}) {
  // #89 (lead's report, 2026-10-31): validate lead and worker modes up front
  // through validatePolicy's own rules, so a bad value is refused here with a
  // clear message instead of landing in policy.json and failing later loads.
  if (opts.lead !== undefined || opts.workersGit !== undefined || opts.workersShell !== undefined) {
    const policy = await import(pathToFileURL(path.join(HOME_DIR, "server/build/policy.js")).href);
    const draft = {};
    try { Object.assign(draft, JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"))); } catch { /* none yet */ }
    if (opts.lead !== undefined) draft.lead = opts.lead;
    if (opts.workersGit !== undefined || opts.workersShell !== undefined) {
      draft.workers = { ...(draft.workers ?? {}) };
      if (opts.workersGit !== undefined) draft.workers.git = opts.workersGit;
      if (opts.workersShell !== undefined) draft.workers.shell = opts.workersShell;
    }
    try {
      policy.validatePolicy(draft);
    } catch (e) {
      console.error(`agent-bridge: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(64);
    }
  }
  configTargetWs = ws; // the runtime the entry targets is this workspace's
  // #119: an existing workspace that already has runtimes installs nothing and
  // must not have its configs pointed at anything older than it already has:
  // init targets the newest installed (a `runtime.pin` that names one of them
  // is the only hold). Without this, a CLI older than the workspace's runtime
  // rewrote the configs down to its own version — the #119 downgrade through
  // init. A fresh workspace installs from a release below and sets its own
  // activeRuntimeVersion.
  {
    const { versions, pin } = installedRuntimes(ws);
    if (versions.length > 0) activeRuntimeVersion = pin ?? versions[0];
  }
  // v0.7.0 (brief v070-runtime-from-release, Part 1): a FRESH workspace — no
  // .agent-bridge/ at all — installs its runtime from the newest release tag
  // on the origin BEFORE any config is written (the configs name the runtime
  // version they point at). A workspace that already has any .agent-bridge/
  // state (init marker, policy, runtime) is not fresh: it keeps today's
  // M1/self-heal behaviour. Offline or no tag: fail with a clear message
  // naming the missing release; never fall back silently to a home copy.
  if (!fs.existsSync(path.join(ws, ".agent-bridge"))) {
    const runtimeHome = await installRuntimeFromRelease(ws);
    if (!runtimeHome) process.exit(1);
  } else {
    // #111 (also #102): an EXISTING workspace whose runtime is missing must
    // not get configs pointing at a runtime that is not there — init never
    // prints success in that case. Repair it through the same release-install
    // path a fresh init uses (installRuntimeFromRelease, defined above), and
    // exit non-zero with a named reason when no release is reachable, before
    // any config is written. The runtime folder existing but empty (a broken
    // or partial state) is treated as missing: the seeded copy is unusable.
    const hasUsableRuntime = (() => {
      try {
        return fs.readdirSync(path.join(ws, ".agent-bridge", "runtime"))
          .some((d) => d !== "staging" && d !== "previous" && fs.existsSync(path.join(ws, ".agent-bridge", "runtime", d, "package.json")));
      } catch {
        return false;
      }
    })();
    if (!hasUsableRuntime) {
      const runtimeHome = await installRuntimeFromRelease(ws);
      if (!runtimeHome) {
        console.error(`agent-bridge: init: the workspace runtime is missing and no release is reachable to install it; nothing was written (see the message above for the reason, #102/#111)`);
        process.exit(1);
      }
    }
  }
  const hosts = opts.hosts; // resolved HostEntry[]
  for (const host of hosts) {
    const { file, mutate } = configFor(host);
    mergeJson(path.join(ws, ...file.split("/")), (d) => {
      for (const [section, servers] of Object.entries(mutate)) {
        d[section] ??= {};
        for (const [name, entry] of Object.entries(servers)) d[section][name] = entry; // seat comes from the MCP handshake
      }
    });
  }
  // v0.6.8 Part 4 (layout spec §3 rules 2-3), widened by #95 (owner,
  // 2026-10-31: "The bridge is not enabling the environment tools on first
  // deployment"): the toolset installs on first deployment — the registry's
  // DEFAULT tools (registry/tools.json `default: true`) plus whatever the
  // profile ADDS; the profile can also opt a default tool out explicitly
  // ({ "id": ..., "optOut": true }). A workspace with no profile gets the
  // defaults; a profile never has to name them.
  // The toolset and library are installed by the same writer the doctor's
  // fix uses (installDefaultToolset below), so init and repair can never
  // drift.
  let profileTools = { tools: [], bundles: [] };
  const guide = requireCjs(path.join(HOME_DIR, "extension", "guide.js"));
  const installDefaultToolset = async (wsDir) => {
    // integrations.js is CommonJS; load it through createRequire (the CLI is ESM).
    const integ = requireCjs(path.join(HOME_DIR, "extension", "integrations.js"));
    const catalog = JSON.parse(fs.readFileSync(path.join(HOME_DIR, "registry", "tools.json"), "utf8"));
    let tools = { tools: [], bundles: [] };
    // Install the pinned tools and their bundles. An install failure is
    // reported but never blocks the config write: the entry's shape comes
    // from the catalog pin, not from what landed on disk.
    try {
      tools = await integ.installWorkspaceTools(wsDir, { bundlesRoot: path.join(HOME_DIR, "integrations") });
      // #79 fix 6: policy keys skipped for want of a validator are printed
      // to stderr, one line per item, so the owner sees them.
      for (const s of tools.skippedPolicy ?? []) {
        console.error(`agent-bridge: skipped ${s.item} (${s.host}): ${s.error}`);
      }
    } catch (e) {
      console.error(`agent-bridge: workspace tool install failed: ${e && e.message ? e.message : e}`);
    }
    // #85: the shared library lands in the workspace's runtime folder.
    try {
      guide.ensureLibrary(wsDir, { home: HOME_DIR });
    } catch (e) {
      console.error(`agent-bridge: library install failed: ${e && e.message ? e.message : e}`);
    }
    return { tools, catalog };
  };
  {
    const { tools, catalog } = await installDefaultToolset(ws);
    profileTools = tools;
    const wanted = (tools.tools ?? [])
      .map((t) => t.id)
      .map((id) => (catalog.tools ?? []).find((x) => x.id === id))
      .filter(Boolean);
    const profile = (() => { try { return JSON.parse(fs.readFileSync(path.join(ws, ".workspace-profile.json"), "utf8")); } catch { return null; } })();
    const optedOut = new Set((profile?.workspace_tools ?? []).map((t) => (typeof t === "object" && t?.optOut ? String(t.id) : null)).filter(Boolean));
    for (const host of hosts) {
      const { file } = configFor(host);
      mergeJson(path.join(ws, ...file.split("/")), (d) => {
        const section = host.mcpConfig.format === "vscode" ? "servers" : "mcpServers";
        d[section] ??= {};
        for (const tool of wanted) {
          if (!tool.mcp) continue;
          const entry = { command: tool.mcp.command, args: tool.mcp.args.map((a) => String(a).replace(/\$\{workspaceFolder\}/g, host.mcpConfig.workspaceVar ?? "${CLAUDE_PROJECT_DIR:-.}")) };
          if (host.mcpConfig.alwaysAllowKey && tool.mcp.alwaysAllow) entry[host.mcpConfig.alwaysAllowKey] = tool.mcp.alwaysAllow;
          d[section][tool.id] = entry;
        }
      });
    }
    // The profile's registry servers (registry/<id>/manifest.json): source
    // travels with the bridge release; data stays under the workspace.
    writeProfileRegistryServers(ws, hosts);
  }
  // #95: the generated guide, written after the toolset install so it is
  // generated from what actually landed. Bridge-owned: regenerated, never
  // merged with hand edits.
  try {
    guide.writeGuide(ws, { installed: profileTools, home: HOME_DIR });
  } catch (e) {
    console.error(`agent-bridge: guide generation failed: ${e && e.message ? e.message : e}`);
  }
  // Hooks (claude-code-hooks api): SessionStart reports bridge state and re-arms
  // the watcher after any restart, for each selected host that has a hooksPath.
  // #119 (owner ruling, 2026-11-01: "The bridge changes hooks not me. I've
  // never changed a hook ever."): init writes the hooks for a new workspace BY
  // DEFAULT (reversing #111's --hooks default). `--no-hooks` is the opt-out.
  // The writer replaces stale agent-bridge commands and keeps the host's own
  // hooks byte-for-byte, so a fresh workspace is armed with the workspace
  // runtime CLI from the first init.
  const hookHosts = hosts.filter((h) => h.hooksPath);
  if (!opts.noHooks) {
    for (const host of hookHosts) writeHostHooks(ws, host);
  } else {
    // The mailbox module is imported here (not at the top): the `mb` import
    // below in the file is only reached by the non-init commands, and init
    // exits before it. The try/catch keeps the console line above.
    let mbMod = null;
    try {
      mbMod = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mailbox.js")).href);
    } catch { /* mailbox unreadable: the console line above still names it */ }
    for (const host of hookHosts) {
      const line = `hooks: unchanged (--no-hooks given; the bridge arms ${HOOK_EVENTS.length} hooks on init by default, and repairs them itself with doctor --fix)`;
      console.log(`agent-bridge: ${host.displayName}: ${line}`);
      try {
        mbMod?.sendMessage(ws, "agent-bridge", "*", `BRIDGE INIT ${line} for ${host.displayName} (${host.hooksPath})`, { subject: "bridge-init" });
      } catch { /* mailbox may not exist yet — the console line above still names it */ }
    }
  }
  // roo-family fallback listener (only needed if the VS Code extension is not installed).
  for (const host of hosts.filter((h) => h.api === "roo-family" && h.mcpConfig.format === "roo")) {
    const dir = path.dirname(path.join(ws, ...host.mcpConfig.path.split("/")));
    fs.mkdirSync(path.join(dir, "commands"), { recursive: true });
    fs.copyFileSync(path.join(HOME_DIR, "templates/listen.md"), path.join(dir, "commands", "listen.md"));
  }
  // Mailbox stays out of git. v0.6.8 Part 4 (layout spec §3 rule 3): the
  // generated host configs are bridge-owned, so they are git-ignored too —
  // the project repo carries only .workspace-profile.json.
  // #89 (Windows seat, 2026-10-31): a host config that is TRACKED while
  // holding entries other than agent-bridge's is NOT git-ignored — the file
  // is the workspace's own, and untracking it is its lead's decision through
  // the review gate. M5's untracking applies only to files the bridge alone
  // owns. Each such file gets a WARN naming it.
  const trackedInGit = (rel) => {
    try {
      execFileSync("git", ["-C", ws, "ls-files", "--error-unmatch", "--", rel], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const carriesOthers = (rel) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ws, ...rel.split("/")), "utf8"));
      const servers = cfg?.servers ?? cfg?.mcpServers ?? {};
      return Object.keys(servers).some((k) => k !== "agent-bridge");
    } catch {
      return false;
    }
  };
  const gi = path.join(ws, ".gitignore");
  const cur = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
  let giNew = cur;
  if (!/^\/?\.agent-bridge\/?$/m.test(giNew)) giNew += `${giNew.endsWith("\n") || giNew === "" ? "" : "\n"}# agent-bridge mailbox\n.agent-bridge/\n`;
  for (const host of hosts) {
    const rel = host.mcpConfig.path;
    if (trackedInGit(rel) && carriesOthers(rel)) {
      // #89: tracked and shared — leave .gitignore alone for it and say so.
      console.error(`agent-bridge: WARN: ${rel} is tracked by git and holds servers other than agent-bridge; left out of .gitignore — this workspace's lead decides, through its own review gate, whether to untrack it`);
      continue;
    }
    if (!new RegExp(`^${rel.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}$`, "m").test(giNew)) giNew += `${giNew.endsWith("\n") ? "" : "\n"}${rel}\n`;
  }
  if (giNew !== cur) fs.writeFileSync(gi, giNew);
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  // #57: the init marker is what makes this folder a bridge workspace; nothing
  // else creates a mailbox. Hosts from an earlier init are kept.
  mergeJson(path.join(ws, ".agent-bridge", "init.json"), (d) => {
    d.bridgeVersion = JSON.parse(fs.readFileSync(path.join(HOME_DIR, "package.json"), "utf8")).version;
    d.hosts = [...new Set([...(Array.isArray(d.hosts) ? d.hosts : []), ...hosts.map((h) => h.id)])];
    d.at = new Date().toISOString();
    d.via = "init";
  });
  // F20: init writes/updates the workspace policy file, never overwriting
  // other keys. Handles must be unique within the file.
  // A (#32): init always writes the policy now, recording the host ids it
  // configured under "initHosts" so repairs restore exactly that set —
  // never every detected host (a self-heal must not add hosts the owner
  // deliberately left out; bob-briefcase's corrected scope, issue #32).
  mergeJson(path.join(ws, ".agent-bridge", "policy.json"), (d) => {
    if (opts.workspaceName) d.workspace = opts.workspaceName;
    // #89: init writes the policy lead and the worker modes, validated up
    // front, never overwriting other keys.
    if (opts.lead !== undefined) d.lead = opts.lead;
    if (opts.workersGit !== undefined || opts.workersShell !== undefined) {
      d.workers = { ...(d.workers ?? {}) };
      if (opts.workersGit !== undefined) d.workers.git = opts.workersGit;
      if (opts.workersShell !== undefined) d.workers.shell = opts.workersShell;
    }
    d.initHosts = [...new Set([...(Array.isArray(d.initHosts) ? d.initHosts : []), ...hosts.map((h) => h.id)])];
    if (opts.workspaceName || (opts.handles && opts.handles.length > 0)) {
      d.handles ??= {};
      // Handles already in the file, minus seats being rewritten now.
      const seen = new Map(Object.entries(d.handles).filter(([seat]) => !opts.handles.some((h) => h.seat === seat)).map(([seat, handle]) => [handle, seat]));
      for (const { seat, handle } of opts.handles) {
        if (seen.has(handle)) {
          throw new Error(`duplicate handle "${handle}" in policy.json (already used by seat "${seen.get(handle)}"): handles must be unique`);
        }
        seen.set(handle, seat);
        d.handles[seat] = handle;
      }
    }
  });
  console.log(`agent-bridge initialised in ${ws}
 ${[...new Map(hosts.map((h) => [h.mcpConfig.path, h])).values()].map((h) => `  ${h.mcpConfig.path.padEnd(20)} ${h.displayName} -> agent-bridge (agent "${h.defaultSeat}")`).join("\n")}
 ${hookHosts.map((h) => `  ${h.hooksPath}  hooks ${opts.noHooks ? "UNCHANGED (--no-hooks; the bridge arms them with init or doctor --fix)" : "armed"} (${h.displayName})`).join("\n")}
 ${hosts.some((h) => h.api === "roo-family") ? '  commands/listen.md       (fallback listener for roo-family hosts without the extension)\n' : ""}  .gitignore           .agent-bridge/
#84: editor windows already open in this folder attach automatically (no window reload needed).
Next: restart the configured agents in this workspace (approve the project MCP servers), and install the extension once per VS Code:
  code --install-extension ${path.join(ws, ".agent-bridge", "runtime", activeRuntimeVersion, "extension", "agent-bridge.vsix")}`);
}

// v0.7.0 (brief v070-runtime-from-release, Part 1): a FRESH workspace (no
// .agent-bridge/ at all) gets its runtime from the newest release tag on the
// repo's origin, through the updater's own staging/verify/test path — never a
// copy of a legacy home install, which is the defect this fixes (a machine
// with an old ~/.agent-bridge used to seed brand-new workspaces with it).
// Reuses extension/updater.js installRuntime: no second installer. The origin
// is $AGENT_BRIDGE_ORIGIN (tests point it at a local bare repo), else the
// running CLI's own git origin. Returns the runtime home, or null with a
// clear message naming the missing release — a silent fallback to a home
// copy is exactly what must not happen.
const installRuntimeFromRelease = async (wsDir) => {
  const updater = requireCjs(path.join(HOME_DIR, "extension", "updater.js"));
  const origin = process.env.AGENT_BRIDGE_ORIGIN
    || (() => {
      try {
        return execFileSync("git", ["-C", HOME_DIR, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        return null;
      }
    })();
  if (!origin) {
    console.error(`agent-bridge: no release origin for the workspace runtime (neither $AGENT_BRIDGE_ORIGIN nor this install's git origin); cannot install into ${wsDir}`);
    return null;
  }
  let refs = "";
  try {
    refs = execFileSync("git", ["ls-remote", "--tags", "--refs", origin, "v*"], { encoding: "utf8", timeout: 120000, stdio: ["ignore", "pipe", "ignore"], env: updater.cleanEnv() });
  } catch (e) {
    console.error(`agent-bridge: cannot reach ${origin} to list release tags (${e instanceof Error ? e.message : String(e)}); cannot install the workspace runtime into ${wsDir}`);
    return null;
  }
  const tags = refs.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.slice(l.lastIndexOf("/") + 1));
  const latest = updater.latestReleaseTag(tags);
  if (!latest) {
    console.error(`agent-bridge: no release tag reachable from ${origin}; cannot install the workspace runtime into ${wsDir} (a fresh workspace installs from a release tag; it never falls back to a home copy)`);
    return null;
  }
  const { home } = await updater.installRuntime(wsDir, latest, { origin });
  // The configs this init writes must point at the release just installed,
  // not at the CLI's own (possibly newer, unreleased) tree.
  activeRuntimeVersion = latest.replace(/^v/, "");
  return home;
};

if (cmd === "init") {
  // agent-bridge init [ws] [--hosts id,id] [--workspace-name <name>] [--handle <seat>=<handle>]...
  const opts = { handles: [] };
  let positional;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace-name") opts.workspaceName = argv[++i];
    else if (a === "--hosts") opts.hostsFlag = argv[++i];
    else if (a === "--handle") {
      const pair = argv[++i];
      const eq = pair ? pair.indexOf("=") : -1;
      if (eq <= 0) {
        console.error("agent-bridge: --handle takes <seat>=<handle>, e.g. --handle lead=bob-briefcase/lead");
        process.exit(64);
      }
      opts.handles.push({ seat: pair.slice(0, eq), handle: pair.slice(eq + 1) });
    } else if (a === "--hooks") { /* #119: hooks are on by default now; kept as a no-op for #111-era commands */ }
    else if (a === "--no-hooks") opts.noHooks = true; // #119: the opt-out from the default hooks write
    // #89: set the policy lead and the worker modes, validated by validatePolicy.
    else if (a === "--lead") opts.lead = argv[++i];
    else if (a === "--workers-git") opts.workersGit = argv[++i];
    else if (a === "--workers-shell") opts.workersShell = argv[++i];
    else if (a === "--json") { /* not for init */ }
    else positional ??= a;
  }
  // #89: the worker-command rulebook's decide depends on `lead`, so init warns
  // when the workspace ends up with no lead set (flag or existing policy).
  {
    let existingLead;
    try { existingLead = JSON.parse(fs.readFileSync(path.join(path.resolve(positional ?? workspace()), ".agent-bridge", "policy.json"), "utf8")).lead; } catch { /* none */ }
    if ((opts.lead ?? existingLead) === undefined) {
      console.error("agent-bridge: WARN: no policy lead is set — decide and the update-request authority need one; pass --lead <seat> or set \"lead\" in .agent-bridge/policy.json");
    }
  }
  const wsDir = path.resolve(positional ?? workspace());
  const reg = await registryFor(wsDir);
  const byId = (id) => {
    const h = reg.hosts.find((x) => x.id === id);
    if (!h) {
      console.error(`agent-bridge: unknown host "${id}". Known hosts: ${reg.hosts.map((x) => x.id).join(", ")}. Add one in .agent-bridge/policy.json "hosts" (see README "Adding a compatible agent").`);
      process.exit(64);
    }
    return h;
  };
  let selected;
  if (opts.hostsFlag) {
    selected = opts.hostsFlag.split(",").map((s) => s.trim()).filter(Boolean).map(byId);
  } else {
    // Default: hosts already configured in this workspace, else today's default set.
    const hostsMod = await import(pathToFileURL(path.join(HOME_DIR, "server/build/hosts.js")).href);
    const detected = hostsMod.detectInstalledHosts(reg, [wsDir]).map((h) => h.id);
    const ids = detected.length > 0 ? detected : DEFAULT_INIT_HOSTS;
    selected = ids.map(byId);
  }
  opts.hosts = selected;
  await init(wsDir, opts);
  process.exit(0);
}

const mb = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mailbox.js")).href);
const ws = workspace();
// Who this seat is, as the bridge recorded it, and the rule it acts under.
const youAre = (seat) => {
  const info = mb.listAgents(ws).find((a) => a.name === seat) ?? { name: seat };
  return `${mb.describeSeat(info)} ${mb.seatRule(seat)}`;
};
const line = (seat, m) => {
  const d = mb.addressFor(seat, m);
  const tag = d.forYou ? "TO YOU" : "BROADCAST, information only";
  return `- ${tag} from ${m.from}${m.subject ? ` [${m.subject}]` : ""} (id ${m.id}${m.replyTo ? `, reply to ${m.replyTo}` : ""}): ${m.body.slice(0, 600)}`;
};

// v0.7.3 #102 (owner, 2026-10-31): ensure the workspace runtime exists. An
// EXISTING workspace with no runtime installs from the newest release tag on
// the origin, through the updater's own installRuntime — the same path a
// fresh init uses. The legacy home install (~/.agent-bridge, a v0.6.x shared
// copy) is NEVER read or copied: it is retired (#103), and an existing
// workspace that copied it stayed coupled to whatever version another
// workspace's updater had staged. Holding a workspace at a version is a
// policy pin (`runtime.pin`), not a home copy. A workspace that already has a
// runtime keeps it (the updater moves it forward). Returns the runtime home,
// or null with a clear message when no release is reachable.
const ensureRuntime = async (wsDir) => {
  // A workspace that already has any runtime keeps it: the running release is
  // its own, and the updater (not the repair) moves it forward.
  // #119: a `runtime.pin` in policy that names one of the installed runtimes
  // is the only way an older version is held — otherwise the newest installed
  // wins, so the repair never writes a config pointing at an older runtime.
  const runtimeRoot = path.join(wsDir, ".agent-bridge", "runtime");
  const { versions, pin } = installedRuntimes(wsDir);
  if (versions.length > 0) {
    activeRuntimeVersion = pin ?? versions[0];
    return path.join(runtimeRoot, activeRuntimeVersion);
  }
  // No runtime: install from a release tag (never a home copy). A pin holds
  // the workspace at the pinned version (#102).
  let tag = null;
  try {
    const pol = JSON.parse(fs.readFileSync(path.join(wsDir, ".agent-bridge", "policy.json"), "utf8"));
    if (pol?.runtime?.pin && typeof pol.runtime.pin === "string") tag = `v${pol.runtime.pin.replace(/^v/, "")}`;
  } catch { /* no policy: newest tag */ }
  const updater = requireCjs(path.join(HOME_DIR, "extension", "updater.js"));
  const origin = process.env.AGENT_BRIDGE_ORIGIN
    || (() => {
      try {
        return execFileSync("git", ["-C", HOME_DIR, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        return null;
      }
    })();
  if (!origin) {
    console.error(`agent-bridge: no release origin for the workspace runtime (neither $AGENT_BRIDGE_ORIGIN nor this install's git origin); cannot install into ${wsDir} (#102: never a copy of the retired home install)`);
    return null;
  }
  let refs = "";
  try {
    refs = execFileSync("git", ["ls-remote", "--tags", "--refs", origin, "v*"], { encoding: "utf8", timeout: 120000, stdio: ["ignore", "pipe", "ignore"], env: updater.cleanEnv() });
  } catch (e) {
    console.error(`agent-bridge: cannot reach ${origin} to list release tags (${e instanceof Error ? e.message : String(e)}); cannot install the workspace runtime into ${wsDir} (#102: never a copy of the retired home install)`);
    return null;
  }
  const tags = refs.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.slice(l.lastIndexOf("/") + 1));
  const wanted = tag && tags.includes(tag) ? tag : tag ? null : updater.latestReleaseTag(tags);
  if (!wanted) {
    console.error(`agent-bridge: no ${tag ? `tag ${tag} (runtime.pin)` : "release tag"} reachable from ${origin}; cannot install the workspace runtime into ${wsDir} (#102: never a copy of the retired home install)`);
    return null;
  }
  const { home } = await updater.installRuntime(wsDir, wanted, { origin });
  activeRuntimeVersion = wanted.replace(/^v/, "");
  return home;
};

// The repair `doctor --fix` applies, through init's own functions. Shared by
// the doctor command and session-start (C, #32). Repairs hooks too: a stale
// or missing hook is repaired by the bridge, not only reported (#119, the
// owner ruling of 2026-11-01).
// #95: the fix also installs the DEFAULT TOOLSET (the registry's default
// tools plus the profile's additions — the board and the shared library),
// because doctor --fix is how an existing workspace is brought up to the
// first-deployment standard, and regenerates .agent-bridge/GUIDE.md so it is
// always current.
const runFix = async (wsDir, _opts = {}) => {
  const guide = requireCjs(path.join(HOME_DIR, "extension", "guide.js"));
  const integ = requireCjs(path.join(HOME_DIR, "extension", "integrations.js"));
  let toolsetNote = "";
  try {
    const tools = await integ.installWorkspaceTools(wsDir, { bundlesRoot: path.join(HOME_DIR, "integrations") });
    // #79 fix 6: policy keys skipped for want of a validator are printed to
    // stderr, one line per item, so the owner sees them.
    for (const s of tools.skippedPolicy ?? []) {
      console.error(`agent-bridge: skipped ${s.item} (${s.host}): ${s.error}`);
    }
    guide.ensureLibrary(wsDir, { home: HOME_DIR });
    guide.writeGuide(wsDir, { installed: tools, home: HOME_DIR });
    toolsetNote = tools.tools.length > 0 ? ` Default toolset ensured: ${tools.tools.map((t) => `${t.id}@${t.version}`).join(", ")}.` : "";
  } catch (e) {
    toolsetNote = ` Default toolset check failed: ${e && e.message ? e.message : e}`;
  }
  const doctor = await import(pathToFileURL(path.join(process.env.AGENT_BRIDGE_REPO || HOME_DIR, "server/build/doctor.js")).href);
  // The workspace's registry hosts (for the gitignore of bridge-owned configs,
  // and for the registry-server re-registration below — one hosts.js load and
  // one registry read shared by both; no third copy of the resolution).
  let hostsMod = null;
  let regHostsForFix = [];
  try {
    hostsMod = await import(pathToFileURL(path.join(HOME_DIR, "server/build/hosts.js")).href);
    regHostsForFix = hostsMod.loadRegistry(HOME_DIR).hosts;
  } catch { /* no registry readable: only the mailbox line is ensured */ }
  const broadcast = (what) => {
    try {
      mb.sendMessage(wsDir, "agent-bridge", "*", `BRIDGE HEALED ${what}`, { subject: "bridge-healed" });
    } catch { /* mailbox may not exist yet */ }
  };
  // v0.7.3 #102: install the runtime before repairing — the regenerated
  // configs point at the workspace runtime, so it must exist first.
  configTargetWs = wsDir;
  const runtimeHome = await ensureRuntime(wsDir);
  // v0.6.8 Part 3: a vendored bridge copy in the workspace tree. The fix
  // repoints the configs (above); the folder itself is the workspace lead's
  // to remove through its own review gate — reported, never deleted.
  let vendoredNote = null;
  for (const dir of ["agent-bridge", "bridge", "agent-bridge-vendored"]) {
    const pkg = path.join(wsDir, dir, "package.json");
    try {
      const p = JSON.parse(fs.readFileSync(pkg, "utf8"));
      if (p?.name === "agent-bridge" && !pkg.startsWith(path.join(wsDir, ".agent-bridge"))) { vendoredNote = dir; break; }
    } catch { /* not a vendored copy */ }
  }
  const result = await doctor.runDoctorFix(wsDir, {
    ...(runtimeHome ? { runtimeHome } : {}),
    root: process.env.AGENT_BRIDGE_REPO || HOME_DIR,
    entryFor: configFor,
    ensureGitignore: () => {
      // The exact write init uses: the mailbox plus every bridge-owned host
      // config (v0.6.8: the configs are generated, so they are git-ignored;
      // the project repo carries only .workspace-profile.json).
      const gi = path.join(wsDir, ".gitignore");
      const cur = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
      let next = cur;
      if (!/^\/?\.agent-bridge\/?$/m.test(next)) next += `${next.endsWith("\n") || next === "" ? "" : "\n"}# agent-bridge mailbox\n.agent-bridge/\n`;
      for (const host of regHostsForFix) {
        const rel = host.mcpConfig.path;
        if (!new RegExp(`^${rel.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}$`, "m").test(next)) next += `${next.endsWith("\n") ? "" : "\n"}${rel}\n`;
      }
      if (next === cur) return false;
      fs.writeFileSync(gi, next);
      return true;
    },
    // v0.6.8 Part 5 (M5): a config that was tracked while carrying a home or
    // absolute path is removed from the git index without deleting the file;
    // committing that removal is the workspace lead's, through its review
    // gate. Returns the removed paths for the fix report.
    untrackConfigs: (paths) => {
      const removed = [];
      for (const rel of paths) {
        try {
          execFileSync("git", ["-C", wsDir, "rm", "-q", "--cached", "--ignore-unmatch", "--", rel], { stdio: "ignore" });
          removed.push(rel);
        } catch { /* not a git repo or not tracked: nothing to remove */ }
      }
      return removed;
    },
    ensureHooks: (host) => {
      // v0.6.9 Part 4: the SAME writer init uses, for every hook event
      // (SessionStart + the journal hooks). #119: always repaired by the
      // bridge, no --hooks gate.
      writeHostHooks(wsDir, host);
    },
    broadcast,
  });
  // v0.7.10: the profile's registry servers are re-registered by the SAME
  // writer init uses (writeProfileRegistryServers), so the self-heal restores
  // a missing source-library (or any other registry) entry.
  let registeredHosts = [];
  try {
    if (!hostsMod) throw new Error("the hosts module could not be loaded earlier in this fix");
    const policy = await import(pathToFileURL(path.join(HOME_DIR, "server/build/policy.js")).href);
    const pr = policy.loadPolicy(wsDir);
    registeredHosts = hostsMod.mergeHosts({ hosts: regHostsForFix }, pr.error ? undefined : pr.policy?.hosts).hosts.filter((h) => (mb.recordedHosts(wsDir) ?? []).includes(h.id));
    if (registeredHosts.length === 0) registeredHosts = hostsMod.detectInstalledHosts({ hosts: regHostsForFix }, [wsDir]);
  } catch (e) {
    // Never swallowed: the cause is reported as a WARN so the owner sees why
    // the registry-server self-heal did not run.
    result.warns.push(`registry-server re-registration skipped: no registry readable (${e && e.message ? e.message : e})`);
  }
  if (registeredHosts.length > 0) writeProfileRegistryServers(wsDir, registeredHosts);
  if (vendoredNote) result.warns.push(`${vendoredNote}/ is a vendored bridge copy: the configs now point at the workspace runtime; the vendored folder is left in place for the workspace's lead to remove through its own review gate`);
  if (toolsetNote) result.repairs.push(`default toolset: ${toolsetNote.trim()}`);
  return result;
};

// #140 (F7): ONE shared filter for `watch` and `wake` — the two commands must
// never disagree about what counts as new work for a seat. The filter is
// RE-EVALUATED on each loop (not a frozen list): whether a reply is held is a
// live question (a waiter can exit), so the answer can change between ticks.
//
// A message counts as new work for `seat` when it is addressed to the seat and
// either (a) it is not a reply (a plain new request), or (b) it is a reply to
// one of the seat's requests AND no live ask/wait process holds it — the F7
// case: a worker's completion report is a reply, the ask that waited for it
// can be gone (timeout, closed window), and no one wakes without this. It
// also counts when it is an alert the doorbell sends while a request of the
// seat is in flight (<seat>-question / <seat>-approval) — those carry a
// replyTo but are for the seat, not the waiter.
//
// The liveness test: a live ask or wait holds a reply when its hold file
// (.agent-bridge/waiting/<seat>/<replyTo>.json) exists and names a live pid.
// ask/wait remove it when they return (reply or timeout); if one is killed
// instead, the file stays but its pid is dead, so the reply counts as unheld. Watch does NOT take
// or keep its own lock: two watchers of one seat share the work, one message
// read by one is acked and never re-delivered (#165's loop guard is that
// readInbox acks; the woken set in wake is per-seat and survives).
//
// The #49 doorbell's alert subjects are `<seat>-question` / `<seat>-approval`
// (v0.6), where <seat> is any registry seat — the names come from the
// registry, never literals, and the pattern must not stay on the stale
// `bridge-question`/`bridge-approval` forms.
const ALERT_SUBJECT = new RegExp(`^(${[...new Set(registryForSync(ws).hosts.map((h) => h.defaultSeat).filter(Boolean))].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})-(question|approval)$`);

// #140: where ask/wait record that they hold a reply for a seat. Under
// <workspace>/.agent-bridge/waiting/<seat>/<replyTo>.json (the id of the
// REQUEST whose reply they hold). Per-seat: two seats asking each other never
// collide. A .waker-style suffix is NOT needed: the file name is the request
// id, which is unique per request.
function waitingDir(seat) {
  return path.join(ws, ".agent-bridge", "waiting", seat);
}
function holdReply(seat, replyToId) {
  const file = path.join(waitingDir(seat), `${replyToId}.json`);
  fs.mkdirSync(waitingDir(seat), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  return file;
}
function releaseReply(seat, replyToId) {
  try { fs.unlinkSync(path.join(waitingDir(seat), `${replyToId}.json`)); } catch { /* not held */ }
}
// Is this reply still held by a LIVE waiter (the ask/wait that wants it)?
// mb.isPidAlive rejects a non-positive or non-integer pid (kill(0|-1, 0)
// would otherwise "succeed" and hold the reply for ever).
function replyHeld(seat, replyToId) {
  try {
    const h = JSON.parse(fs.readFileSync(path.join(waitingDir(seat), `${replyToId}.json`), "utf8"));
    return mb.isPidAlive(h.pid);
  } catch {
    return false; // not held (or unreadable): no live waiter
  }
}
// The one filter watch and wake share (#140). `seat` is the watching seat.
// readInbox already limits the inbox to messages sent to the seat or to every
// seat; broadcasts must still wake it (they can ask the seat by name).
const heldReplyFilter = (seat) => (m) =>
  !m.replyTo || ALERT_SUBJECT.test(m.subject ?? "") || !replyHeld(seat, m.replyTo);

// Mesh: a seat name that stands for a paired workspace's seat is routed through the
// mesh gateway. Loaded lazily; a workspace that never ran `mesh init` costs one stat.
async function meshRoute(name) {
  if (!fs.existsSync(path.join(ws, ".agent-bridge", "mesh", "config.json"))) return null;
  return (await import(pathToFileURL(path.join(HOME_DIR, "server/build/mesh/client.js")).href)).meshRoute(ws, name);
}
async function meshCall(alias, op, args) {
  const client = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mesh/client.js")).href);
  return client.meshCall(ws, client.requirePeer(ws, alias), op, args);
}
const meshErr = (e) => (e && e.code && e.name === "MeshError" ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
async function meshCallOrExit(alias, op, args) {
  try {
    return await meshCall(alias, op, args);
  } catch (e) {
    console.error(`agent-bridge: ${meshErr(e)}`);
    process.exit(1);
  }
}

// #49: ask must not return on the first alert. While waiting for the reply
// (the message whose replyTo is the request id), every other unread message —
// an approval alert, a forwarded question, anything — is printed to stderr
// and the wait continues until the reply or the timeout. The request id is in
// the JSON output, so a timed-out ask can be resumed with `wait <id>`.
if (cmd === "ask") {
  const me = requireMe();
  const timeoutMs = Number(a3 || 3600) * 1000;
  const sent = mb.sendMessage(ws, me, a1, body(a2));
  // #140: this ask holds the reply to `sent` while it lives, so `watch` does
  // not double-report it (the waiter gets it; see heldReplyFilter above).
  holdReply(me, sent.id);
  const deadline = Date.now() + timeoutMs;
  // #49: alerts print to stderr, each once; the wait itself never acks
  // anything (an acked reply would be lost to the filter below).
  const isReply = (m) => m.replyTo === sent.id && (m.from === a1 || m.from === "agent-bridge");
  const seen = new Set();
  const r = await new Promise((resolve) => {
    const check = () => {
      const unread = mb.allMessages(ws).filter((m) => !m.cancelled && (m.to === me || m.to === "*") && m.from !== me);
      const reply = unread.find(isReply);
      if (reply) {
        // #140: mark only the reply read (as `wait` does). Left unread, it
        // would wake every `watch` once this ask released its hold.
        mb.readInbox(ws, me, { ack: true, filter: (m) => m.id === reply.id });
        return resolve(reply);
      }
      for (const m of unread) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        console.error(`agent-bridge: alert while waiting for the reply to ${sent.id} (from ${m.from}${m.subject ? ` [${m.subject}]` : ""}, id ${m.id}): ${m.body.slice(0, 600)}`);
      }
      if (Date.now() >= deadline) resolve(null);
      else setTimeout(check, 500);
    };
    check();
  });
  out({ sent, reply: r ?? null });
  releaseReply(me, sent.id); // #140: no longer holding it
  process.exit(r ? 0 : 5);
} else if (cmd === "wait") {
  // #49: resume waiting for the reply to a request an ask gave up on.
  const me = requireMe();
  const timeoutMs = Number(a2 || 3600) * 1000;
  const original = mb.allMessages(ws).find((m) => m.id === a1);
  if (!original) {
    console.error(`agent-bridge: no message with id ${a1}`);
    process.exit(64);
  }
  // #140: like ask, a wait holds the reply to the request it resumes, so a
  // running watch does not double-report what this process is about to get.
  holdReply(me, a1);
  const deadline = Date.now() + timeoutMs;
  const r = await new Promise((resolve) => {
    const check = () => {
      const reply = mb.readInbox(ws, me, { ack: true, filter: (m) => m.replyTo === a1 && (m.from === original.to || m.from === "agent-bridge") })[0];
      if (reply) resolve(reply);
      else if (Date.now() >= deadline) resolve(null);
      else setTimeout(check, 500);
    };
    check();
  });
  out({ waitedFor: a1, reply: r ?? null });
  releaseReply(me, a1); // #140: no longer holding it
  process.exit(r ? 0 : 5);
} else if (cmd === "send") out(mb.sendMessage(ws, requireMe(), a1, body(a2)));
// F4: cancel a request. With AGENT_BRIDGE_NAME set, the CLI cancels as that
// seat (and the mailbox enforces issuer-only); with nothing set it acts as the
// human seat, so the person at the terminal can cancel any request.
else if (cmd === "cancel") {
  const seat = me || mb.HUMAN_SEAT;
  const reason = trailing(2).join(" ") || "cancelled by requester";
  const local = mb.cancelRequest(ws, seat, a1, reason);
  // A request to a paired workspace's seat is cancelled there too (the local cancel stands either way).
  const route = await meshRoute(local.message.to);
  if (!route) out(local);
  else {
    try {
      out({ ...local, remote: await meshCall(route.alias, "cancel", { as: seat, id: a1, reason: reason.slice(0, 500) }) });
    } catch (e) {
      out({ ...local, remoteError: meshErr(e), note: `cancelled here; ${route.alias} could not be told, so it may still act on the request` });
    }
  }
  process.exit(0);
}
// v0.6.6: decide a worker's pending approval (issuer or lead; hash-guarded).
// agent-bridge decide <requestId> approve|reject <hash> [reason]
// #181: on a reject of a waiting tool/command/use_mcp_server prompt the
// reason is delivered to the worker as the rejection's feedback; otherwise it
// is journaled and quoted in the notes only.
else if (cmd === "decide") {
  const seat = me || mb.HUMAN_SEAT;
  // v0.7.15 A2: agent-bridge decide seat=<seat> approve|reject <hash>
  // [reason] decides the seat's CURRENT prompt by hash — for prompts with
  // no bridged request (a Zoo-started task, an interrupt instruction).
  // Lead or human seat only; a seat never decides its own prompt.
  if (a1 && a1.startsWith("seat=")) {
    const targetSeat = a1.slice("seat=".length);
    const decision = a2;
    const hash = a3;
    const reason = trailing(4).join(" ");
    if (decision !== "approve" && decision !== "reject") {
      console.error("agent-bridge: decide takes approve|reject as its second argument");
      process.exit(64);
    }
    const route = await meshRoute(targetSeat);
    if (route) out(await meshCallOrExit(route.alias, "decide", { as: seat, seat: route.seat, decision, hash, ...(reason ? { reason: reason.slice(0, 4000) } : {}) }));
    else out(mb.decideSeatApproval(ws, seat, targetSeat, decision, hash, reason));
    process.exit(0);
  }
  const decision = a2;
  const hash = a3;
  const reason = trailing(4).join(" ");
  if (decision !== "approve" && decision !== "reject") {
    console.error("agent-bridge: decide takes approve|reject as its second argument");
    process.exit(64);
  }
  const sent = mb.allMessages(ws).find((m) => m.id === a1);
  const route = sent ? await meshRoute(sent.to) : null;
  if (route) out(await meshCallOrExit(route.alias, "decide", { as: seat, id: a1, decision, hash, ...(reason ? { reason: reason.slice(0, 4000) } : {}) }));
  else out(mb.decideApproval(ws, seat, a1, decision, hash, reason));
  process.exit(0);
}
// v0.7.15 E: the persistent approval watcher on the lead host's side. The
// doorbell's tick runs only while a VS Code window is open; Codex, Claude
// and Zoo seats on other machines have no such tick, so the watcher polls
// every watched seat's prompt records and transcript continuously. A
// persistent watcher is the owner's requirement (lead review, 22 Dec).
// Config: policies/approval-daemon.json (committed), overridable per
// workspace by .agent-bridge/approval-daemon.json.
else if (cmd === "approval-watch") {
  const daemon = await import(pathToFileURL(path.join(process.env.AGENT_BRIDGE_REPO || HOME_DIR, "extension", "approval-daemon.js")).href);
  const cfg = daemon.loadDaemonConfig(ws);
  const watched = argv.filter((a) => !a.startsWith("--")).slice(1).filter((a) => a !== cmd);
  const pollMs = (Number(cfg.pollSeconds) > 0 ? Number(cfg.pollSeconds) : 5) * 1000;
  const limiter = daemon.rateLimiter(cfg);
  console.error(`agent-bridge: approval watcher starting (poll ${cfg.pollSeconds}s, cap ${cfg.maxDecisionsPerMinute}/min, decide cap ${cfg.decideMaxTries}); workspaces: ${ws}${watched.length ? `; extra seats: ${watched.join(", ")}` : ""}`);
  let windowStart = Date.now();
  const stateFile = path.join(ws, ".agent-bridge", "approval-watch-state.json");
  let decided = {};
  try { decided = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  const seen = (id, hash) => decided[`${id}:${String(hash).slice(0, 12)}`] === true;
  const mark = (id, hash) => { decided[`${id}:${String(hash).slice(0, 12)}`] = true; try { fs.writeFileSync(stateFile, JSON.stringify(decided)); } catch {} };
  const watch = async () => {
    if (Date.now() - windowStart > 60_000) { windowStart = Date.now(); limiter.reset(); }
    // Watch every seat's prompt record and the zoo-approval alerts in the
    // transcript, continuously.
    let alerts = [];
    try { alerts = mb.transcript(ws, 100).filter((m) => m.subject && m.subject.endsWith("-approval") && m.approvalHash); } catch {}
    for (const a of alerts) {
      if (seen(a.id, a.approvalHash)) continue;
      if (!limiter.allow()) break;
      limiter.record();
      mark(a.id, a.approvalHash);
      // Judge the prompt's command by confinement (reads included); the
      // queue escalates to the lead and owner when it cannot judge.
      // The body is a kind sentence, a blank line, then the command or the tool
      // JSON; judgePrompt reads that content, not the sentence.
      const command = a.body.split(/\n\s*\n/)[1]?.trim() ?? a.body.slice(0, 300);
      const layout = mb.gitLayout ? mb.gitLayout(ws) : null;
      const worktree = (layout && layout.worktrees && layout.worktrees[0]) || ws;
      const verdict = daemon.judgePrompt({ seat: a.to, workspace: ws, worktree, allowedRoots: [] }, a.body);
      if (verdict.action === "reject") {
        console.error(`agent-bridge: REJECT (rule ${verdict.rule}) for seat ${a.to}: ${String(command).slice(0, 160)}`);
        try {
          const res = await mb.decideSeatApproval(ws, mb.HUMAN_SEAT, a.from, "reject", a.approvalHash, `approval daemon: ${verdict.rule}`);
          console.error(`agent-bridge: reject result for seat ${a.from}: ${JSON.stringify(res).slice(0, 200)}`);
        } catch (e) { console.error(`agent-bridge: reject failed for seat ${a.from}: ${e && e.message ? e.message : e}`); }
      } else if (verdict.action === "queue") {
        daemon.enqueueTriage(ws, { seat: a.to, requestId: a.replyTo ?? null, hash: a.approvalHash, rule: verdict.rule, command: String(command).slice(0, 300) });
        console.error(`agent-bridge: QUEUED for triage (rule ${verdict.rule}) for seat ${a.to}`);
        // #212: tell the lead now, so a prompt nobody pre-approved is not found by chance.
        try {
          mb.bridgeNotice(ws, a.to, daemon.queuedNoticeText({ seat: a.from, rule: verdict.rule, command, hash: a.approvalHash }), { subject: "approval-needs-lead", replyTo: a.replyTo });
        } catch (e) { console.error(`agent-bridge: could not notify ${a.to} of the queued prompt: ${e && e.message ? e.message : e}`); }
      } else {
        // The verdict is "approve": decide it, the same way a reject is decided
        // (by request when the alert names one, else by seat). Before this the
        // daemon only logged the verdict and never answered the prompt.
        // The prompt belongs to the seat that raised the alert (a.from), not the
        // alert's addressee (the lead). Decide that seat's current prompt by
        // hash, and log the result as the bridge reports it, applied or not.
        try {
          const res = await mb.decideSeatApproval(ws, mb.HUMAN_SEAT, a.from, "approve", a.approvalHash, `approval daemon: ${verdict.rule}`);
          console.error(`agent-bridge: APPROVE (${verdict.rule}) seat ${a.from}: ${String(command).slice(0, 120)} -> ${JSON.stringify(res).slice(0, 200)}`);
        } catch (e) { console.error(`agent-bridge: approve failed for seat ${a.from}: ${e && e.message ? e.message : e}`); }
      }
    }
  };
  await watch();
  const timer = setInterval(watch, pollMs);
  const stop = () => { clearInterval(timer); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
// v0.7.15 B5: onboard a seat's wake support. discover (role card: seat,
// host, wake method) → a DIFF the human approves (printed, then applied
// only after the owner confirms --yes; never a settings file edited
// without the approved-diff step) → install of the hook → a test wake → a
// doctor check. Every file the hook touches is listed with its removal
// command; `agent-bridge onboard --remove <seat>` reverses it.
// Claude: .claude/settings.json gains the Stop hook with asyncRewake: true
// running wake-poll.mjs. Codex: the hook config location is NOT verified
// (the README says so itself); the discover step verifies it on this
// machine before anything is written, and if unverified onboarding
// reports it and installs nothing — the honest path, not a silent skip.
// Zoo: nothing to write (its windows are already doorbelled). Bob: the
// existing bob-wake path; nothing new.
else if (cmd === "onboard") {
  const remove = argv.includes("--remove");
  const yes = argv.includes("--yes");
  const args = argv.filter((a) => !a.startsWith("--")).slice(1);
  const seat = args[0];
  if (!seat) {
    console.error("usage: agent-bridge onboard <seat> [--yes] | onboard --remove <seat> [--yes]");
    process.exit(64);
  }
  const repoRoot = process.env.AGENT_BRIDGE_REPO || HOME_DIR;
  // The wake method per vendor: the seat's host decides, from the shipped
  // integration READMEs (lookup_integration is the same source of truth).
  // Part R: the seat→wake-method mapping lives in the shipped registry
  // (hosts/registry.json `onboard` blocks), never as literals here.
  const reg = registryForSync(ws);
  const onboardHosts = reg.hosts.filter((h) => h.onboard);
  const wakeMethodFor = (s) => {
    const host = onboardHosts.find((h) => h.defaultSeat === s);
    if (!host) return null;
    const o = host.onboard;
    return {
      vendor: host.id,
      version: o.version ?? null,
      // Part R: the onboard block alone decides what onboarding writes; the
      // host-level hooksPath is where a host's hooks live, not what `onboard`
      // installs (bob: hooks exist but onboarding installs nothing).
      hookFile: o.hookFile ?? null,
      script: o.script ?? null,
      unverifiedLocation: o.unverifiedLocation === true,
      note: o.note,
    };
  };
  const m = wakeMethodFor(seat);
  if (!m) {
    console.error(`agent-bridge: no shipped wake method for seat '${seat}' (known: ${onboardHosts.map((h) => h.defaultSeat).join(", ")})`);
    process.exit(64);
  }
  // discover: the role card.
  console.log(`onboard ${seat}:`);
  console.log(`  seat:        ${seat}`);
  console.log(`  host:        ${m.vendor}${m.version ? ` ${m.version}` : ""}`);
  console.log(`  wake method: ${m.script ? `Stop hook (asyncRewake) running ${m.script}` : m.note}`);
  console.log(`  hook file:   ${m.hookFile ?? "(none — nothing written)"}`);
  if (m.unverifiedLocation) {
    console.log(`  NOTE: the ${m.vendor} hook config location (${m.hookFile}) is NOT verified on this machine; onboarding installs nothing until it is verified (see the integration README).`);
  }
  const wakeStateFile = path.join(ws, ".agent-bridge", `wake-state-${seat}.json`);
  if (remove) {
    // Reverse: remove the hook entry and the wake-state record; the script
    // itself ships with the runtime and is not the workspace's to delete.
    if (!m.hookFile) {
      console.log(`onboard --remove ${seat}: nothing was installed (${m.note ?? "no hook file"}); removing the wake-state record only`);
    } else if (!yes) {
      console.log(`onboard --remove ${seat}: would remove the Stop hook from ${path.join(ws, m.hookFile)} and delete ${wakeStateFile}. Re-run with --yes to apply.`);
      process.exit(0);
    } else {
      const hookPath = path.join(ws, m.hookFile);
      try {
        const settings = JSON.parse(fs.readFileSync(hookPath, "utf8"));
        if (settings.hooks && settings.hooks.Stop) {
          settings.hooks.Stop = settings.hooks.Stop.map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !(h.command && h.command.includes("wake-poll.mjs"))) } : g)).filter((g) => !(g && g.command && g.command.includes("wake-poll.mjs")) && !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
          if (settings.hooks.Stop.length === 0) delete settings.hooks.Stop;
          if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
          fs.writeFileSync(hookPath, JSON.stringify(settings, null, 2) + "\n");
          console.log(`onboard --remove ${seat}: Stop hook removed from ${hookPath}`);
        } else {
          console.log(`onboard --remove ${seat}: no wake Stop hook found in ${hookPath}`);
        }
      } catch (e) {
        console.log(`onboard --remove ${seat}: ${hookPath} not changed (${e && e.code === "ENOENT" ? "file absent" : e.message})`);
      }
      try { fs.unlinkSync(wakeStateFile); console.log(`onboard --remove ${seat}: wake-state record removed`); } catch {}
    }
    process.exit(0);
  }
  if (!m.hookFile) {
    console.log(`onboard ${seat}: nothing to install (${m.note}); doctor reports the doorbell/wake state as-is`);
    process.exit(0);
  }
  if (m.unverifiedLocation) {
    console.log(`onboard ${seat}: installed NOTHING — the ${m.vendor} hook config location is unverified. Verify it on this machine (see ${path.join(repoRoot, "integrations", m.vendor, m.version, "README.md")}), then re-run.`);
    process.exit(0);
  }
  // The diff the human approves: the exact JSON change, printed before it
  // is applied. Nothing is written without --yes.
  const hookPath = path.join(ws, m.hookFile);
  // A no-script seat never reaches here (the !m.hookFile guard above), but
  // never call path functions on a missing script either.
  const scriptAbs = m.script ? path.join(repoRoot, m.script) : null;
  if (!scriptAbs) {
    console.error(`agent-bridge: onboard ${seat}: no wake script for ${m.vendor}; nothing to install (${m.note})`);
    process.exit(0);
  }
  const command = `node "${scriptAbs}" "${ws}" ${seat}`;
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(hookPath, "utf8")); } catch { /* fresh */ }
  settings.hooks = settings.hooks ?? {};
  // Claude Code and Codex both need a matcher group: { hooks: [ {command} ] }.
  // A flat { type, command } entry in the Stop array is not a valid group.
  const existing = (settings.hooks.Stop ?? []).map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !(h.command && h.command.includes("wake-poll.mjs"))) } : g)).filter((g) => !(g && g.command && g.command.includes("wake-poll.mjs")) && !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
  const proposed = [...existing, { hooks: [{ type: "command", command, async: true, asyncRewake: true, timeout: 86400 }] }];
  const diffBefore = JSON.stringify({ ...(settings.hooks ?? {}), Stop: settings.hooks.Stop ?? [] }, null, 2);
  const diffAfter = JSON.stringify({ ...settings.hooks, Stop: proposed }, null, 2);
  console.log(`\nThe change to ${hookPath} (hooks only):\n--- before\n${diffBefore}\n--- after\n${diffAfter}\n`);
  console.log(`Removal: agent-bridge onboard --remove ${seat}`);
  if (!yes) {
    console.log(`\nNOTHING WAS WRITTEN. Re-run with --yes to apply this diff.`);
    process.exit(0);
  }
  settings.hooks.Stop = proposed;
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, JSON.stringify(settings, null, 2) + "\n");
  console.log(`onboard ${seat}: Stop hook installed in ${hookPath}`);
  // The test wake: write a pending task, run the poller once with a short
  // bound, and record whether it exited 2 (wake) in wake-state-<seat>.json
  // (B6: doctor reads this file).
  const pendingFile = path.join(ws, ".agent-bridge", `wake-${seat}.json`);
  fs.mkdirSync(path.dirname(pendingFile), { recursive: true }); // a workspace not yet initialised has no .agent-bridge/
  fs.writeFileSync(pendingFile, JSON.stringify({ from: "onboard-test", body: "test wake from agent-bridge onboard", at: new Date().toISOString() }));
  let testWake = false;
  try {
    const { execFileSync } = await import("node:child_process");
    const r = execFileSync(process.execPath, [scriptAbs, ws, seat], {
      env: { ...process.env, AGENT_BRIDGE_WAKE_BOUND_MS: "5000", AGENT_BRIDGE_WAKE_POLL_MS: "200" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    testWake = false; // exit 0: no wake (should not happen with a pending file)
  } catch (e) {
    testWake = e.status === 2; // exit 2: the wake fired
  }
  fs.writeFileSync(wakeStateFile, JSON.stringify({ seat, method: m.script, hookFile: m.hookFile, testWake, at: new Date().toISOString() }) + "\n");
  console.log(`onboard ${seat}: test wake ${testWake ? "OK (the poller exited 2)" : "FAILED (the poller did not exit 2)"}; recorded in ${wakeStateFile}`);
  console.log(`onboard ${seat}: run \`agent-bridge doctor\` for the full check`);
  process.exit(0);
}
// v0.7.1 #88: reload a worker seat's window over the bridge (lead or human
// seat only, audited). With AGENT_BRIDGE_NAME set, the CLI acts as that seat
// (the mailbox enforces lead/human); with nothing set it acts as the human
// seat. agent-bridge reload <seat> [reason...]
else if (cmd === "reload") {
  const seat = me || mb.HUMAN_SEAT;
  const reason = trailing(2).join(" ") || "reload requested over the bridge";
  const route = await meshRoute(a1);
  if (route) out(await meshCallOrExit(route.alias, "reload", { as: seat, seat: route.seat, reason: reason.slice(0, 500) }));
  else out(mb.reloadSeat(ws, seat, a1, reason));
  process.exit(0);
}
// v0.7.1 #86: request an update check over the bridge (lead or human seat
// only, audited). agent-bridge update-check
else if (cmd === "update-check") {
  const seat = me || mb.HUMAN_SEAT;
  if (explicitPeer) out(await meshCallOrExit(explicitPeer, "update_check", { as: seat }));
  else out(mb.requestUpdateCheck(ws, seat));
  process.exit(0);
}
// v0.7.3 #86: the plain per-machine status report (any seat; pure reads).
// agent-bridge status
else if (cmd === "status") {
  if (explicitPeer) out(await meshCallOrExit(explicitPeer, "status", {}));
  else out(mb.bridgeStatus(ws));
  process.exit(0);
}
// #59: interrupt a worker seat and control its queue. With AGENT_BRIDGE_NAME
// set, the CLI acts as that seat (the mailbox enforces lead /
// interruptibleBy); with nothing set it acts as the human seat.
// agent-bridge interrupt <seat> [reason] [-- instruction]
// agent-bridge queue <seat>
// agent-bridge queue-drop <seat> <messageId> [reason]
// agent-bridge queue-reorder <seat> <messageId> [beforeMessageId]
else if (cmd === "interrupt") {
  const seat = me || mb.HUMAN_SEAT;
  const rest = trailing(2);
  const sep = rest.indexOf("--");
  const reasonPart = sep >= 0 ? rest.slice(0, sep) : rest;
  const instruction = sep >= 0 ? rest.slice(sep + 1).join(" ") : "";
  const reason = reasonPart.join(" ") || "interrupted";
  const route = await meshRoute(a1);
  if (route) out(await meshCallOrExit(route.alias, "interrupt", { as: seat, seat: route.seat, reason: reason.slice(0, 500), ...(instruction ? { instruction } : {}) }));
  else out(mb.interruptSeat(ws, seat, a1, reason, instruction));
  process.exit(0);
}
else if (cmd === "queue") {
  const seat = me || mb.HUMAN_SEAT;
  const route = await meshRoute(a1);
  if (route) out(await meshCallOrExit(route.alias, "queue", { as: seat, seat: route.seat }));
  else out(mb.listQueue(ws, seat, a1));
  process.exit(0);
}
else if (cmd === "queue-drop") {
  const seat = me || mb.HUMAN_SEAT;
  const reason = trailing(3).join(" ") || "dropped from the queue";
  const route = await meshRoute(a1);
  if (route) out(await meshCallOrExit(route.alias, "queue_drop", { as: seat, seat: route.seat, id: a2, reason: reason.slice(0, 500) }));
  else out(mb.dropQueued(ws, seat, a1, a2, reason));
  process.exit(0);
}
else if (cmd === "queue-reorder") {
  const seat = me || mb.HUMAN_SEAT;
  const route = await meshRoute(a1);
  if (route) out(await meshCallOrExit(route.alias, "queue_reorder", { as: seat, seat: route.seat, id: a2, ...(a3 ? { before: a3 } : {}) }));
  else out(mb.reorderQueue(ws, seat, a1, a2, a3));
  process.exit(0);
}
// Mesh: pair this workspace with others and run the gateway that links them. Loaded
// only here, so no other command pays for it. See docs/mesh.md.
else if (cmd === "mesh") {
  const meshCli = await import(pathToFileURL(path.join(HOME_DIR, "server/build/mesh/cli.js")).href);
  const code = await meshCli.meshCommand(ws, argv.slice(1), {
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    entry: path.join(HOME_DIR, "server/build/mesh/gateway-main.js"),
  });
  process.exit(code);
}
else if (cmd === "inbox") out(mb.deliveryFor(ws, requireMe(), mb.readInbox(ws, requireMe(), { ack: true })));
else if (cmd === "agents") out(explicitPeer ? await meshCallOrExit(explicitPeer, "list_agents", {}) : mb.listAgents(ws));
else if (cmd === "transcript") out(explicitPeer ? await meshCallOrExit(explicitPeer, "transcript", { limit: Math.min(Number(a1 || 20), 200) }) : mb.transcript(ws, Number(a1 || 20)));
else if (cmd === "watch") {
  // #140: the filter is heldReplyFilter — ONE shared filter, the same one
  // `wake` uses, so the two commands can never disagree about what counts as
  // new work. A reply to an earlier request of ours counts as new work when no
  // live ask/wait holds it; see the comment at heldReplyFilter below.
  const seat = requireMe();
  const fresh = heldReplyFilter(seat);
  for (;;) {
    const waiting = mb.readInbox(ws, seat, { filter: fresh });
    if (waiting.length > 0) {
      out({
        you: youAre(seat),
        messages: waiting.map((m) => {
          const d = mb.addressFor(seat, m);
          return { id: m.id, from: m.from, addressedTo: d.addressedTo, forYou: d.forYou, note: d.note, subject: m.subject, replyTo: m.replyTo, body: m.body.slice(0, 800) };
        }),
      });
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
} else if (cmd === "wake") {
  // For a Claude Code hook with "asyncRewake": block until a message this seat
  // has not yet been woken for arrives, print it, exit 2 — which wakes an idle
  // session. Exit 0 means nothing to wake for (another waker holds the seat).
  // #45: `wake <seat>` (one argument) is the owner/lead form: it reports the
  // seat's inbox state (doorbell seats are woken by polling) and exits
  // non-zero when the seat has no waker — a live doorbell, or this CLI's own
  // watch loop. A silent no-op must never look like success.
  if (a1 && !/^\d+$/.test(a1)) {
    const seat = a1;
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    const info = mb.listAgents(ws).find((x) => x.name === seat);
    if (!info || !alive(info.pid)) {
      console.error(`agent-bridge: seat ${seat} has no waker ${info ? "(its process is gone)" : "(no seat record)"}; nothing can wake it. Start its host (or re-arm its watcher) in the workspace.`);
      process.exit(3);
    }
    const inbox = info.inbox && info.inbox !== "attached" ? ` [inbox ${info.inbox}]` : "";
    console.log(`agent-bridge: seat ${seat} is live (pid ${info.pid})${inbox} — doorbell seats are woken by polling; its next tick (≤1 s) picks up unread messages.`);
    process.exit(0);
  }
  const seat = requireMe();
  const dir = path.join(ws, ".agent-bridge", "agents");
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `${seat}.waker.pid`);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  try {
    const held = Number(fs.readFileSync(lock, "utf8"));
    if (held && held !== process.pid && alive(held)) process.exit(0); // one waker per seat
  } catch { /* no lock yet */ }
  fs.writeFileSync(lock, String(process.pid));
  const release = () => { try { if (Number(fs.readFileSync(lock, "utf8")) === process.pid) fs.unlinkSync(lock); } catch {} };
  process.on("exit", release);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(0));
  // Announced-but-unread messages must not wake the seat on every turn.
  const wokenFile = path.join(dir, `${seat}.woken`); // not .json: agents/*.json is read as seat records
  const woken = new Set((() => { try { return JSON.parse(fs.readFileSync(wokenFile, "utf8")); } catch { return []; } })());
  // #140: the SAME filter watch uses (heldReplyFilter above) — one filter,
  // not two copies, so the two commands can never disagree about what counts
  // as new work. The woken set stays as #165's loop guard on top of it: a
  // message wake already announced is never announced again, whatever the
  // filter says.
  const freshFilter = heldReplyFilter(seat);
  for (;;) {
    const fresh = mb.readInbox(ws, seat, { filter: freshFilter }).filter((m) => !woken.has(m.id));
    if (fresh.length > 0) {
      for (const m of fresh) woken.add(m.id);
      fs.writeFileSync(wokenFile, JSON.stringify([...woken].slice(-500)));
      const lines = fresh.map((m) => line(seat, m));
      const direct = fresh.filter((m) => m.to === seat).length;
      process.stdout.write(
        `agent-bridge: ${fresh.length} new message(s), ${direct} sent to you. ${youAre(seat)}\n` +
          `Read them with the read_inbox tool. Act on the ones sent to you; broadcasts are information unless they ask ${seat} by name.\n` +
          `${lines.join("\n")}\n`
      );
      process.exit(2);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
} else if (cmd === "journal-hook") {
  // v0.7.0 Task 3 (#31): a host hook (PostToolUse/UserPromptSubmit/Stop) that
  // journals the event. Reads the hook payload JSON on stdin (the same shape
  // the SessionStart hook receives: corpora/vendor/claude-code hooks
  // reference; Bob: lifecycle-hooks.md:23-40). ALWAYS exits 0 — a broken
  // payload or a journal failure must never fail the host's hook run.
  let payload = null;
  try { payload = JSON.parse(fs.readFileSync(0, "utf8")); } catch { /* malformed stdin: exit 0 */ }
  try {
    if (payload && typeof payload.hook_event_name === "string") {
      const journal = await import(pathToFileURL(path.join(HOME_DIR, "server/build/journal.js")).href);
      // The seat: the hooks host's defaultSeat (the host whose hooksPath the
      // hook fired for), overridable by env. No seat literal: the registry
      // owns the names (part R, no hard-coding).
      const seat = process.env.AGENT_BRIDGE_NAME || (() => {
        const reg = registryForSync(ws);
        const h = reg.hosts.find((x) => x.api === "claude-code-hooks") ?? reg.hosts.find((x) => x.hooksPath);
        if (!h) throw new Error("no hooks host registered");
        return h.defaultSeat;
      })();
      const ev = payload.hook_event_name;
      if (ev === "PostToolUse") {
        journal.appendJournal(ws, seat, {
          kind: "step",
          text: `${payload.tool_name ?? "tool"} used`,
          source: "hook",
          data: {
            tool: payload.tool_name,
            ...(payload.tool_input && typeof payload.tool_input.path === "string" ? { path: payload.tool_input.path } : {}),
            ...(typeof payload.tool_response === "string" ? { output: payload.tool_response } : {}),
          },
        });
      } else if (ev === "UserPromptSubmit") {
        journal.appendJournal(ws, seat, { kind: "step", text: "user prompt submitted", source: "hook", data: { state: "busy" } });
      } else if (ev === "Stop") {
        journal.appendJournal(ws, seat, { kind: "step", text: "host turn stopped", source: "hook", data: { state: "idle" } });
      }
    }
  } catch { /* journaling must never fail the hook */ }
  process.exit(0);
} else if (cmd === "session-start") {
  // C (#32): the Claude Code SessionStart hook runs doctor --fix. Whichever
  // agent starts first heals the workspace — configs AND hooks (#119: the
  // bridge repairs a stale or missing hook itself). Must be fast, always exit
  // 0, and print one summary line (Claude Code puts SessionStart output into
  // context). A failed repair is reported, never fatal.
  let heal = "";
  try {
    const fix = await runFix(ws, {});
    heal = fix.repairs.length > 0 ? ` Self-heal: ${fix.repairs.join("; ")}.` : "";
    for (const w of fix.warns) console.error(`[agent-bridge] heal warning: ${w}`);
  } catch (e) {
    console.error(`[agent-bridge] self-heal failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // v0.7.0 Task 6 (#31): the seat's open goal from its journal, so the
  // SessionStart output tells the agent what it was doing.
  let resumeNote = "";
  try {
    if (me) {
      // Same resolution as the other server imports: the repo beside this CLI
      // when the temp/test home has no build.
      const repo = process.env.AGENT_BRIDGE_REPO || (fs.existsSync(path.join(HOME_DIR, "server/build/resume.js")) ? HOME_DIR : path.dirname(fileURLToPath(import.meta.url)) + "/..");
      const resume = await import(pathToFileURL(path.join(repo, "server/build/resume.js")).href);
      const read = resume.readForResume(ws, me);
      const summary = resume.buildResume(read.entries, {});
      if (!/^No open work/.test(summary)) resumeNote = ` Open work:\n${summary}`;
    }
  } catch { /* no journal yet: nothing to resume */ }
  const unread = me ? mb.readInbox(ws, me).length : 0;
  const model = (a) => (a.llm ? `${a.llm}${a.llmSource && a.llmSource !== "detected" ? ` [${a.llmSource}]` : ""}` : "model not disclosed");
  // #84: the seats this workspace's recorded roo-family hosts give — only
  // those are supposed to have a doorbell.
  const doorbellSeats = (() => {
    try {
      const reg = registryForSync(ws);
      const recorded = mb.recordedHosts(ws) ?? [];
      return reg.hosts.filter((h) => h.api === "roo-family" && recorded.includes(h.id)).map((h) => h.defaultSeat);
    } catch {
      return [];
    }
  })();
  // #84: a seat kept alive only by its MCP server shows "doorbell idle" — it
  // cannot be woken, which the old "live" hid.
  const agents = mb.listAgents(ws, { doorbellSeats }).map((a) => `${a.name} (${[a.product ?? a.host ?? "unknown", model(a)].join(", ")}) ${a.stale ? "STALE (missed its own heartbeats)" : a.alive ? "live" : "offline"}${a.doorbell === "idle" ? " [doorbell idle]" : ""}${a.inbox && a.inbox !== "attached" ? ` [inbox ${a.inbox}]` : ""}${a.inflight ? ` [in-flight ${a.inflight.requestId} (${a.inflight.taskId}${typeof a.inflight.ageMinutes === "number" ? `, ${a.inflight.ageMinutes} min` : ""})${typeof a.inflight.lastProgressMinutesAgo === "number" ? ` [last progress ${a.inflight.lastProgressMinutesAgo} min ago]` : ""}]` : ""}`).join("; ") || "none yet";
  // #51: the Claude seat comes from policy or the registry, never a guess.
  // With no AGENT_BRIDGE_NAME: policy lead, else the claude-code-hooks host's
  // defaultSeat, else the first roo-family defaultSeat, else "<seat>".
  const exampleSeat = (() => {
    try {
      const reg = registryForSync(ws);
      const hooks = reg.hosts.find((h) => h.api === "claude-code-hooks");
      const roo = reg.hosts.find((h) => h.api === "roo-family");
      const lead = (() => { try { return JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8")).lead; } catch { return undefined; } })();
      return lead ?? (hooks ? hooks.defaultSeat : roo ? roo.defaultSeat : "<seat>");
    } catch {
      return "<seat>";
    }
  })();
  // #51: with no AGENT_BRIDGE_NAME, the summary line and the watcher hint name
  // the seat this workspace's policy or registry gives Claude Code, so the
  // hook output is actionable instead of "(seat unset)".
  const fallbackSeat = me || exampleSeat;
  // #95: the session-start output points every seat at the generated GUIDE —
  // the workspace's tools (the board), the rules, the ADLC process, and where
  // the plan and backlog live — so an agent that knows nothing else knows
  // where to start.
  const guideNote = fs.existsSync(path.join(ws, ".agent-bridge", "GUIDE.md"))
    ? ` Read .agent-bridge/GUIDE.md first: this workspace's tools (the backlog board), the rules and the ADLC process.`
    : "";
  console.log(
    `[agent-bridge] ${me ? `${youAre(me)} ` : ""}Workspace mailbox ${path.join(ws, ".agent-bridge")}. Unread for ${fallbackSeat}: ${unread}. Agents: ${agents}.${heal}${resumeNote}${guideNote} ` +
      `Re-arm the inbox watcher now: run \`${me ? `AGENT_BRIDGE_NAME=${me} ` : `AGENT_BRIDGE_NAME=${fallbackSeat} `}node ${path.join(HOME_DIR, "cli/agent-bridge.mjs")} --workspace ${ws} watch\` in the background, and re-arm it after every wake. ` +
      `Prompt another seat with: node ${path.join(HOME_DIR, "cli/agent-bridge.mjs")} --workspace ${ws} ask ${exampleSeat} "<request>" [seconds].`
  );
} else if (cmd === "audit" && a1 === "verify") {
  const r = mb.verifyAudit(ws);
  out({ file: mb.auditFile(ws), ...r });
  process.exit(r.ok ? 0 : 1);
} else if (cmd === "audit" && a1 === "tail") {
  let lines = [];
  try { lines = fs.readFileSync(mb.auditFile(ws), "utf8").trim().split("\n"); } catch { /* no trail yet */ }
  out(lines.slice(-Number(a2 || 20)).filter(Boolean).map((l) => JSON.parse(l)));
} else if (cmd === "doctor") {
  // F3: one command that checks the whole install and says exactly what to fix.
  // The checks are pure functions in server/src/doctor.ts; this only formats.
  // v0.6.1 (#32): --fix repairs bridge-owned files through init's own
  // functions (mergeJson, the .gitignore append). #119: hooks are repaired
  // too, with no --hooks gate (the owner ruling of 2026-11-01).
  const fixWanted = argv.includes("--fix");
  let fixSummary = null;
  if (fixWanted) {
    fixSummary = await runFix(ws, {});
    for (const r of fixSummary.repairs) console.log(`fixed: ${r}`);
    for (const w of fixSummary.warns) console.log(`WARN: ${w}`);
    console.log(`doctor --fix: ${fixSummary.repairs.length} repair(s), ${fixSummary.warns.length} warning(s)`);
  }
  const doctor = await import(pathToFileURL(path.join(process.env.AGENT_BRIDGE_REPO || HOME_DIR, "server/build/doctor.js")).href);
  const report = doctor.runDoctor(ws, {
    repo: process.env.AGENT_BRIDGE_REPO || HOME_DIR,
    home: process.env.AGENT_BRIDGE_HOME || HOME_DIR,
    workspaceFolders: [ws],
    env: process.env,
  });
  if (argv.includes("--json")) {
    out({ workspace: ws, ...(fixSummary ? { fix: fixSummary } : {}), ...report });
  } else {
    for (const c of report.checks) {
      const mark = c.status === "OK" ? "OK  " : c.status === "WARN" ? "WARN" : "FAIL";
      console.log(`${mark}  ${c.name}: ${c.detail}`);
      if (c.fix) console.log(`      fix: ${c.fix}`);
    }
    console.log(report.anyFail ? "doctor: FAIL — fix the items above" : "doctor: no failures");
  }
  process.exit(report.exitCode);
} else {
  console.error("usage: init [ws] [--hosts id,id] [--workspace-name <name>] [--handle <seat>=<handle>]... [--lead <seat>] [--workers-git none|commit-only|full] [--workers-shell plain-only|any] [--no-hooks] | ask <to> <text|file|-> [secs] | wait <messageId> [secs] | send <to> <text|file|-> | cancel <messageId> [reason] | decide <messageId> approve|reject <hash> [reason] | decide seat=<seat> approve|reject <hash> [reason] | interrupt <seat> [reason] [-- instruction] | reload <seat> [reason] | update-check [--peer <alias>] | status [--peer <alias>] | queue <seat> | queue-drop <seat> <messageId> [reason] | queue-reorder <seat> <messageId> [beforeId] | mesh init|invite|accept|peers|status|caps|broadcasts|lan-address|set|revoke|start|stop|logs | inbox | watch | wake | approval-watch | agents [--peer <alias>] | transcript [n] [--peer <alias>] | session-start | journal-hook | audit verify | audit tail [n] | doctor [--json] [--fix]");
  process.exit(64);
}
