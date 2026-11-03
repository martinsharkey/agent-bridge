/**
 * mcp-agent-bridge/src/workspace.ts
 *
 * #57: which folder is a bridge workspace, and the rule that a mailbox only
 * exists where the bridge was set up.
 *
 * A folder qualifies (is "initialised") when it carries the init marker
 * `.agent-bridge/init.json` written by `agent-bridge init`, or when a host
 * config the registry knows names the agent-bridge server there (workspaces
 * set up before the marker existed). A bare `.agent-bridge/` with neither is a
 * stray: it is never attached to and never written to.
 *
 * In a multi-root window the folders are ranked, not taken in order:
 *   1. a folder where one of the caller's own hosts' configs names agent-bridge;
 *   2. a folder with the init marker;
 *   3. a folder where any registered host's config names agent-bridge.
 * The best non-empty rank wins only when it holds exactly one folder; two or
 * more is ambiguous and nothing is attached.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isWorkspaceMcpHost, loadRegistry, mergeHosts, type HostEntry, type Registry } from "./hosts.js";
import { loadPolicy } from "./policy.js";

export const INIT_FILE = "init.json";
/** Error code on the refusal, so callers can report it in one line. */
export const NOT_INITIALISED = "AGENT_BRIDGE_NOT_INITIALISED";

export interface InitMarker {
  /** The bridge version that wrote the marker, when known. */
  bridgeVersion?: string;
  /** Registry host ids configured in this folder. */
  hosts: string[];
  at: string;
  /** "init" when written by `agent-bridge init`; "legacy" when written on first use of a configured folder. */
  via: "init" | "legacy";
}

function rootOf(ws: string): string {
  return path.join(ws, ".agent-bridge");
}

export function initFile(ws: string): string {
  return path.join(rootOf(ws), INIT_FILE);
}

/**
 * The shipped registry, found either from the bridge install root (the
 * server's build) or next to this module (the extension's copy).
 */
export function shippedRegistry(): Registry {
  try {
    return loadRegistry();
  } catch {
    return loadRegistry(path.dirname(fileURLToPath(import.meta.url)));
  }
}

/** The shipped registry plus the hosts `ws`'s own policy adds. */
export function registryFor(ws: string): Registry {
  const pr = loadPolicy(ws);
  return mergeHosts(shippedRegistry(), pr.error ? undefined : pr.policy?.hosts);
}

/** Registry hosts whose config in `ws` has an agent-bridge server entry. */
export function configuredHosts(ws: string, reg: Registry): HostEntry[] {
  return reg.hosts.filter((host) => {
    if (!isWorkspaceMcpHost(host)) return false;
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ws, ...host.mcpConfig.path.split("/")), "utf8"));
      return Boolean((cfg?.servers ?? cfg?.mcpServers ?? {})["agent-bridge"]);
    } catch {
      return false;
    }
  });
}

export function hasInitMarker(ws: string): boolean {
  return fs.existsSync(initFile(ws));
}

export function isInitialised(ws: string, reg: Registry = registryFor(ws)): boolean {
  return hasInitMarker(ws) || configuredHosts(ws, reg).length > 0;
}

/** A `.agent-bridge/` that was never set up: no marker and no host config. */
export function isStray(ws: string, reg: Registry = registryFor(ws)): boolean {
  return fs.existsSync(rootOf(ws)) && !isInitialised(ws, reg);
}

export function writeInitMarker(ws: string, marker: Omit<InitMarker, "at"> & { at?: string }): InitMarker {
  const full: InitMarker = { ...marker, at: marker.at ?? new Date().toISOString() };
  fs.mkdirSync(rootOf(ws), { recursive: true });
  const file = initFile(ws);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(full, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return full;
}

const qualified = new Set<string>();

/**
 * Make sure `ws` may hold a mailbox before anything is written to it. Throws
 * when the folder was never set up, so no read, heartbeat or send can create a
 * stray mailbox. A configured folder without the marker gets one (legacy).
 */
export function requireInitialised(ws: string): void {
  const key = path.resolve(ws);
  if (qualified.has(key)) return;
  if (!hasInitMarker(ws)) {
    const hosts = configuredHosts(ws, registryFor(ws));
    if (hosts.length === 0) {
      throw Object.assign(new Error(`agent-bridge is not initialised in ${ws}: run \`agent-bridge init\` there`), { code: NOT_INITIALISED });
    }
    writeInitMarker(ws, { hosts: hosts.map((h) => h.id), via: "legacy" });
  }
  qualified.add(key);
}

export interface WorkspaceChoice {
  /** The folder to attach to, when exactly one wins. */
  chosen?: string;
  /** 1-3 for the winning rank, when there is one. */
  rank?: number;
  /** Two or more folders tied at the best rank: attach to none of them. */
  ambiguous: string[];
  /** Folders holding a `.agent-bridge/` that was never set up. */
  strays: string[];
}

/**
 * Rank the open folders. `registryFor` gives each folder's registry (shipped
 * entries plus its policy's hosts); `ownHostIds` are the hosts the caller
 * drives, whose own config is the strongest evidence.
 */
export function chooseWorkspace(
  folders: string[],
  registryFor: (ws: string) => Registry,
  ownHostIds: string[]
): WorkspaceChoice {
  const ranks: string[][] = [[], [], []];
  const strays: string[] = [];
  for (const ws of folders) {
    const reg = registryFor(ws);
    const configured = configuredHosts(ws, reg).map((h) => h.id);
    if (configured.some((id) => ownHostIds.includes(id))) ranks[0].push(ws);
    else if (hasInitMarker(ws)) ranks[1].push(ws);
    else if (configured.length > 0) ranks[2].push(ws);
    else if (fs.existsSync(rootOf(ws))) strays.push(ws);
  }
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i].length === 1) return { chosen: ranks[i][0], rank: i + 1, ambiguous: [], strays };
    if (ranks[i].length > 1) return { ambiguous: ranks[i], strays };
  }
  return { ambiguous: [], strays };
}

/**
 * Walk up from `startDir` to the nearest initialised folder. A stray
 * `.agent-bridge/` on the way is passed over.
 */
export function discoverInitialised(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(rootOf(dir)) && isInitialised(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
