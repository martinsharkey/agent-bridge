/**
 * mcp-agent-bridge/src/mailbox.ts
 *
 * Workspace-scoped agent mailbox. One JSON file per message under
 * <workspace>/.agent-bridge/messages/, so each workspace has its own mailbox
 * and nothing is shared across VS Code windows or processes.
 *
 * Grounding (Node.js 24 docs):
 * - Atomic publish: write temp file then fs.renameSync —
 *   Node.js fs docs, "fs.renameSync(oldPath, newPath)".
 * - Instant wake: fs.watch on the messages directory, with a 1 s polling
 *   fallback because "The fs.watch API is not 100% consistent across
 *   platforms" — Node.js fs docs, "fs.watch … Caveats".
 * - Ids: crypto.randomUUID — Node.js crypto docs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { loadPolicy, handleFor, refusedNeed, outsideWorkspacePath, commandsHash } from "./policy.js";
import { requireInitialised, discoverInitialised } from "./workspace.js";
export { handleFor, loadPolicy, workerInstructions, commandsHash, recordedHosts, loadApprovedCommands, effectiveCommands, refusedAllowEntry, RULEBOOK_SHA256, outsideWorkspacePath, type Policy, type ApprovedCommands } from "./policy.js";
// v0.7.0 Task 2: the bridge journals its own events (goal/done/abandoned).
// Task 6: the doorbell also resumes through these copies.
import { appendJournal, redact } from "./journal.js";
import * as resumeMod from "./resume.js";
export { appendJournal };
export const readForResume = resumeMod.readForResume;
export const buildResume = resumeMod.buildResume;
// #41: the bridge's own seat identity (one constant, shared with resume).
export const BRIDGE_SEAT = resumeMod.BRIDGE_SEAT;
export { chooseWorkspace, writeInitMarker, requireInitialised, isStray, shippedRegistry, INIT_FILE } from "./workspace.js";

export interface Message {
  id: string;
  ts: string;
  from: string;
  to: string; // agent name or "*" for broadcast
  /** Additional recipients for an alert that must retain one canonical mailbox event. */
  cc?: string[];
  subject?: string;
  /** v0.6.6: on a zoo-approval alert, the sha256 of the exact pending prompt (kind:detail). */
  approvalHash?: string;
  body: string;
  replyTo?: string;
  /** F4: true once the request was cancelled; never delivered as new work again. */
  cancelled?: boolean;
  cancelledBy?: string;
  cancelledAt?: string;
  cancelReason?: string;
  /** F20: the sender's estate-unique handle, when policy.json gives it one. */
  fromHandle?: string;
  /** #41: the seat that actually generated this message, when the bridge (not
   *  the named sender) wrote it — bridge-generated replies are never signed as
   *  the recipient seat. */
  generatedBy?: string;
  /** True on a refusal bounced back to the sender by policy (F7a); never a task. */
  refusal?: boolean;
  /** Needs the sender declared for this message (F7a: policy beats brief). */
  needs?: string[];
  /** #219: which workspace guardrail the bridge checked on this brief, and that it passed. */
  guardrailNote?: string;
  /**
   * Mesh: set when the message arrived over the agent mesh from a paired
   * workspace, as "mesh:<peer alias>". `from` is then the peer's proxy seat
   * name, never a local seat. Absent on every local message.
   */
  via?: string;
}

/**
 * #52: a seat's wake path as last checked by whatever wakes it (a doorbell).
 * `status` is "confirmed" when the path was checked and works, or
 * "FAILED: <reason>" when it was checked and does not.
 */
export interface WakeStatus {
  level: string;
  status: string;
  checkedAt: string;
  action?: string;
}

function wakeDir(ws: string): string {
  return path.join(bridgeRoot(ws), "wake");
}

/** Record a seat's wake status; returns the previous one (or undefined). */
export function recordWake(ws: string, seat: string, wake: Omit<WakeStatus, "checkedAt">): WakeStatus | undefined {
  assertName(seat);
  const file = path.join(wakeDir(ws), `${seat}.json`);
  const prev = readWake(ws, seat);
  fs.mkdirSync(wakeDir(ws), { recursive: true });
  writeAtomic(file, JSON.stringify({ ...wake, checkedAt: new Date().toISOString() }));
  if (!prev || prev.status !== wake.status) appendAudit(ws, { event: "seat-wake", seat, level: wake.level, status: wake.status });
  return prev;
}

/** A seat's last recorded wake status, if any. */
export function readWake(ws: string, seat: string): WakeStatus | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(wakeDir(ws), `${seat}.json`), "utf8")) as WakeStatus; } catch { return undefined; }
}

// v0.7.15 C (Addendum 2, 22 Dec 2026): unique permanent seat identity.
// Evidence: the same seat name claude exists on two workspaces; decisions
// were logged as "APPROVED by claude" or "APPROVED by air-claude"
// depending on the path. Every seat gets a permanent id (seat_ + a
// ULID-style timestamp+random string) generated ONCE at onboarding and
// never edited, plus a friendly display name that can be renamed without
// breaking history. Messages, approvals and the audit refer to the name as
// before (wire compatibility); the id rides in the seat record, the audit
// rows and list_agents.

export interface AgentInfo {
  name: string;
  lastSeen: string;
  pid: number;
  /** v0.7.15 C: the permanent seat id (seat_<ulid>), generated once at onboarding, never edited or reused. */
  seatId?: string;
  /** v0.7.15 C: the friendly display name (e.g. "Air Lead"), renameable without changing the id. */
  friendlyName?: string;
  /** F20: the estate-unique handle from policy.json, when set. */
  handle?: string;
  /** #52: how this seat is woken and whether that was last confirmed (wake/<seat>.json). */
  wake?: WakeStatus;
  /** Bob adapter's current host-state and bounded wake-ring evidence. */
  wakeState?: { lastObserved: string; ringCount: number; lastRingAt: number | null; waitingRequestIds: string[]; requests?: Record<string, { attempts: number; nextAttemptAt: number; status: string }> };
  /** F20: the declared workspace name from policy.json, when set. */
  workspace?: string;
  /** The extension/host this agent runs in, as reported over MCP initialize. */
  host?: string;
  hostVersion?: string;
  /** The product the agent is, from its extension's own manifest (displayName). */
  product?: string;
  /** The extension id and version, when known: "zoocodeorganization.zoo-code 3.83.1". */
  productId?: string;
  /**
   * How the seat was tied to its product: "ancestry" (an ancestor process ran
   * from the extension's folder), "client-name" (exactly one installed
   * extension declares the MCP client name), "host-api" (a doorbell read it
   * from the editor's extension API), or "client-reported" (only the name the
   * client sent, which nothing corroborates).
   */
  productVia?: "ancestry" | "client-name" | "host-api" | "client-reported";
  /** The application the agent runs inside, from its product.json: "IBM Bob - Insiders". */
  ide?: string;
  ideVersion?: string;
  /** Raw facts behind the identity, kept for audit. */
  evidence?: SeatEvidence;
  /** The model behind the seat. A seat keeps its name when its model changes. */
  llm?: string;
  /**
   * Where `llm` came from, strongest first. An agent often does not know which
   * model it is, so a value the bridge read from the host outranks one the agent
   * declared about itself, and a declaration never overwrites a detection.
   */
  llmSource?: LlmSource;
  /**
   * How often this seat's own heartbeat fires, in ms, as declared by the seat
   * (#45). listAgents marks the seat `stale` when it has missed
   * STALE_AFTER_MISSED_BEATS of its own beats; no per-host timeout.
   */
  beatEveryMs?: number;
  /**
   * What the seat's inbox loop is doing (#45): "attached", "busy: …",
   * "waiting: host task <id> open", or "idle: …". Reported by the seat.
   */
  inbox?: string;
  /**
   * The seat's in-flight request, if any (#76): the request id, the host task
   * id, and the age in minutes since the task started. Reported by the seat's
   * heartbeat from its persisted inflight file; never persisted itself.
   * #108 adds lastProgressMinutesAgo: minutes since the doorbell last saw a
   * progress signal (host message, tool call, journal step or answered
   * prompt) — the heartbeat's live value, so `agents` and `status` can say
   * "last progress <n> min ago".
   */
  inflight?: { requestId: string; taskId: string; ageMinutes?: number; lastProgressMinutesAgo?: number };
  /**
   * #93/#103: the server script this seat's process runs from, as the config
   * that launched it named it (resolved to an absolute path at heartbeat
   * time). doctor FAILs when a live seat runs from outside the workspace.
   */
  serverScript?: string;
  /** Computed by listAgents from lastSeen and beatEveryMs; never persisted. */
  stale?: boolean;
  /** Computed by listAgents from `pid`; never persisted. */
  alive?: boolean;
  /**
   * #84: the seat's DOORBELL liveness, computed by listAgents — "live" (a
   * fresh heartbeat record the doorbell itself wrote) or "idle" (the seat is
   * kept alive by something else, e.g. its MCP server, and cannot be woken).
   * Never persisted.
   */
  doorbell?: "live" | "idle";
}

export interface SeatEvidence {
  client?: string;
  clientVersion?: string;
  osUser?: string;
  hostname?: string;
  /** Executables from this process up to the IDE, without arguments. */
  chain?: string[];
  extensionPath?: string;
  manifestSha256?: string;
  /** Installed extensions that declare the client name, when attribution was attempted. */
  candidates?: string[];
}

export type LlmSource = "detected" | "configured" | "declared";
const LLM_RANK: Record<LlmSource, number> = { declared: 0, configured: 1, detected: 2 };

/** Seat metadata a heartbeat may carry. */
export type SeatMeta = Partial<
  Pick<AgentInfo, "host" | "hostVersion" | "product" | "productId" | "productVia" | "ide" | "ideVersion" | "evidence" | "llm" | "llmSource" | "beatEveryMs" | "inbox" | "inflight" | "serverScript" | "wakeState" | "friendlyName">
>;
// `inflight` is carried on the seat record for `agents` (#76) but is NOT part
// of the identity digest: it changes every heartbeat by design.
const IDENTITY_KEYS = ["host", "hostVersion", "product", "productId", "productVia", "ide", "ideVersion", "evidence", "beatEveryMs", "inbox", "serverScript"] as const;
const SEAT_EXTRA_KEYS = ["inflight", "wakeState"] as const;

/** A seat that has missed this many of its own declared beats is shown as stale (#45). */
export const STALE_AFTER_MISSED_BEATS = 3;

/** What the MCP client told us about itself during initialize. */
export interface HostIdentity {
  /** Raw `clientInfo.name` from the initialize handshake. */
  client: string;
  version?: string;
  /** The bridge's canonical host slug. */
  host: string;
  /** The seat name this host takes by default. */
  name: string;
  /** True when no mapping named the seat and it was derived from the product or client name. */
  derived: boolean;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_BODY = 200_000;

/**
 * Seat-name conventions: what each team calls an agent, not facts about it.
 * Identity (product, IDE, model) is never read from here; it is established
 * from evidence in host.ts. A product with no convention is named after the
 * first word of its own displayName ("Codex – OpenAI's coding agent" → codex).
 * Keys are matched against the attributed extension id, the slug of its
 * displayName, then the client name. Override per workspace in
 * `<bridgeRoot>/hosts.json`.
 */
const DEFAULT_HOSTS: Record<string, string> = {
  "claude-code": "claude",
  claude: "claude",
  "roo-code": "zoo",
  "zoo-code": "zoo",
  roo: "zoo",
  zoo: "zoo",
  "ibm-bob": "bob",
  bob: "bob",
};

export function assertName(name: string, field = "agent name"): void {
  if (!NAME_RE.test(name)) throw new Error(`invalid ${field} "${name}": use lowercase letters, digits and dashes (max 32)`);
}

export function bridgeRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".agent-bridge");
}

/**
 * Walk up from `startDir` (default: cwd) to find the nearest directory that
 * contains an initialised `.agent-bridge/` mailbox. Returns the workspace root
 * (the parent of `.agent-bridge/`), or null if none is found. A stray mailbox
 * on the way is passed over (#57).
 */
export function discoverWorkspace(startDir?: string): string | null {
  return discoverInitialised(startDir ?? process.cwd());
}

/** Lowercase, dash-separated, trimmed to the 32 chars a name allows. */
export function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
}

/** Workspace host → seat overrides, merged over DEFAULT_HOSTS. */
function hostMap(bridgeRootDir: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(bridgeRootDir, "hosts.json"), "utf8")) as Record<string, string>;
    const normalised: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) normalised[slugify(k)] = v;
    return { ...DEFAULT_HOSTS, ...normalised };
  } catch {
    return { ...DEFAULT_HOSTS };
  }
}

/**
 * Derive a seat identity from what the MCP client said about itself. An
 * unrecognised client keeps its own slugified name rather than inheriting
 * somebody else's seat, and is reported with `derived: true` so the first
 * connection from a new extension can be recorded and mapped deliberately.
 */
export function resolveHostIdentity(
  bridgeRootDir: string,
  client: string,
  version?: string,
  extension?: { id: string; displayName?: string }
): HostIdentity {
  const clientSlug = slugify(client) || "unknown";
  const productSlug = extension?.displayName ? slugify(extension.displayName) : undefined;
  const host = extension?.id ?? clientSlug;
  const map = hostMap(bridgeRootDir);
  const mapped = map[host] ?? (productSlug ? map[productSlug] : undefined) ?? map[clientSlug];
  const firstWord = extension?.displayName ? slugify(extension.displayName.split(/[\s–—-]+/)[0] ?? "") : "";
  const name = mapped ?? (firstWord || clientSlug);
  return { client, ...(version ? { version } : {}), host, name, derived: mapped === undefined };
}

/** Record an unmapped client so `hosts.json` can be filled in from fact, not guesswork. */
export function recordUnknownHost(bridgeRootDir: string, id: HostIdentity): void {
  const file = path.join(bridgeRootDir, "hosts-seen.json");
  let seen: Record<string, { client: string; version?: string; firstSeen: string; lastSeen: string }> = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* first sighting */
  }
  const now = new Date().toISOString();
  seen[id.host] = {
    client: id.client,
    ...(id.version ? { version: id.version } : {}),
    firstSeen: seen[id.host]?.firstSeen ?? now,
    lastSeen: now,
  };
  requireInitialised(path.dirname(bridgeRootDir));
  fs.mkdirSync(bridgeRootDir, { recursive: true });
  writeAtomic(file, JSON.stringify(seen, null, 2));
}

/**
 * Read the seat name persisted for `host` from `<bridgeRoot>/names.json`.
 * With no host, falls back to the legacy single-seat `.name` file, which could
 * only ever hold one name for the whole workspace.
 */
export function readAgentName(bridgeRootDir: string, host?: string): string | null {
  if (host) {
    try {
      const names = JSON.parse(fs.readFileSync(path.join(bridgeRootDir, "names.json"), "utf8")) as Record<string, string>;
      const found = names[host];
      if (found) return found;
    } catch {
      /* fall through to the legacy file */
    }
    return null;
  }
  try {
    return fs.readFileSync(path.join(bridgeRootDir, ".name"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Persist a seat name against its host in `<bridgeRoot>/names.json`, so several
 * agents in one workspace each remember their own seat across restarts.
 */
export function writeAgentName(bridgeRootDir: string, name: string, host?: string): void {
  requireInitialised(path.dirname(bridgeRootDir));
  fs.mkdirSync(bridgeRootDir, { recursive: true });
  if (!host) {
    writeAtomic(path.join(bridgeRootDir, ".name"), name);
    return;
  }
  const file = path.join(bridgeRootDir, "names.json");
  let names: Record<string, string> = {};
  try {
    names = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* first seat in this workspace */
  }
  names[host] = name;
  writeAtomic(file, JSON.stringify(names, null, 2));
}
function messagesDir(ws: string): string {
  return path.join(bridgeRoot(ws), "messages");
}
function agentsDir(ws: string): string {
  return path.join(bridgeRoot(ws), "agents");
}
// #57: only a folder set up by `agent-bridge init` (or configured for a host
// before the init marker existed) may hold a mailbox; this throws otherwise.
function ensureDirs(ws: string): void {
  requireInitialised(ws);
  fs.mkdirSync(messagesDir(ws), { recursive: true });
  fs.mkdirSync(agentsDir(ws), { recursive: true });
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, data);
  sweepStaleTmp(path.dirname(file));
  renameWithRetry(fs.renameSync, tmp, file);
}

// #54 (2026-10-31): on Windows, antivirus or a watcher can hold the
// destination open for a moment, and fs.renameSync then fails with EPERM or
// EBUSY — the CLI crashed on exactly that during heartbeat. A short retry
// with a back-off rides out the lock; only a persistent lock fails, and then
// with a message that names the file.
/** Synchronous sleep (writeAtomic is sync); Atomics.wait is the standard way. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface RenameRetryOpts {
  tries?: number;
  waitMs?: number;
}

/**
 * Rename `from` to `to` through `rename`, retrying a few times when the
 * error is EPERM or EBUSY (Windows: the file is briefly locked by antivirus
 * or a watcher). Any other error is thrown immediately, unchanged. When every
 * try fails, throws a clear Error naming `to`. Pure aside from the sleep.
 */
export function renameWithRetry(
  rename: (from: string, to: string) => void,
  from: string,
  to: string,
  { tries = 4, waitMs = 50 }: RenameRetryOpts = {},
): void {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      last = e;
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY") throw e;
      if (i < tries - 1) sleepSync(waitMs * (i + 1));
    }
  }
  throw new Error(
    `could not replace ${to}: it stayed locked (${(last as NodeJS.ErrnoException)?.code ?? "error"}) after ${tries} tries — rename of ${from}`,
  );
}

/**
 * #54: a crashed write leaves `<file>.tmp-<pid>-<uuid>` files behind as
 * evidence. The next write to the same folder sweeps tmp files older than
 * `maxAgeMs` (default 5 minutes, so a concurrent writer's in-flight tmp file
 * is never touched). Best-effort: files that cannot be stat'd or unlinked
 * (locked themselves) are skipped, not thrown. Returns the swept paths.
 */
export function sweepStaleTmp(dir: string, { maxAgeMs = 5 * 60_000, now = Date.now() }: { maxAgeMs?: number; now?: number } = {}): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const swept: string[] = [];
  for (const name of names) {
    if (!name.includes(".tmp-")) continue;
    const p = path.join(dir, name);
    try {
      if (now - fs.statSync(p).mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(p);
      swept.push(p);
    } catch {
      /* locked or already gone: skip */
    }
  }
  return swept;
}

/** True when a process with this pid is still running. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 performs the permission and existence check without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Register or refresh this process against `agent`. Metadata is merged, so a
 * plain heartbeat from a later send never erases the host or model recorded at
 * registration.
 */
/** v0.7.15 C: a ULID-style seat id — 10 chars of ms timestamp (Crockford
 * base32) + 16 chars of crypto randomness, prefixed seat_. Generated once
 * per seat at onboarding; never edited, never reused. */
export function generateSeatId(): string {
  const enc = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let ts = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = enc[ts % 32] + time;
    ts = Math.floor(ts / 32);
  }
  let rand = "";
  const bytes = crypto.randomBytes(16);
  for (let i = 0; i < 16; i++) rand += enc[bytes[i] % 32];
  return `seat_${time}${rand}`;
}

export function heartbeat(ws: string, agent: string, meta: SeatMeta = {}): AgentInfo {
  assertName(agent);
  ensureDirs(ws);
  const file = path.join(agentsDir(ws), `${agent}.json`);
  let prev: Partial<AgentInfo> = {};
  try {
    prev = JSON.parse(fs.readFileSync(file, "utf8")) as AgentInfo;
  } catch {
    /* first registration */
  }
  const info: AgentInfo = { name: agent, lastSeen: new Date().toISOString(), pid: process.pid };
  // v0.7.15 C: the permanent id is generated ONCE — the first heartbeat
  // that finds no id on the record writes one; no later heartbeat ever
  // changes it (an existing id is kept as-is, and a rename never touches
  // it). The friendly name is renameable by the seat or the policy.
  info.seatId = prev.seatId ?? generateSeatId();
  if (meta.friendlyName ?? prev.friendlyName) info.friendlyName = meta.friendlyName ?? prev.friendlyName;
  if (!info.friendlyName && prev.name && prev.seatId) info.friendlyName = prev.friendlyName;
  const prevWakeState = prev.wakeState;
  for (const key of IDENTITY_KEYS) {
    const value = meta[key] ?? prev[key];
    if (value) (info as unknown as Record<string, unknown>)[key] = value;
  }
  // #76: `inflight` follows the seat's live report — set while a request is in
  // flight, dropped the moment the seat stops reporting one. Never inherited
  // from the previous record.
  for (const key of SEAT_EXTRA_KEYS) {
    if (meta[key] ?? prev[key]) (info as unknown as Record<string, unknown>)[key] = meta[key] ?? prev[key];
  }
  // A weaker source never replaces a stronger one: an agent's guess about its
  // own model must not overwrite what the bridge read from its host.
  const incoming = meta.llm ? (meta.llmSource ?? "declared") : undefined;
  const keepPrev = prev.llm && (!incoming || LLM_RANK[incoming] < LLM_RANK[prev.llmSource ?? "declared"]);
  if (keepPrev) {
    info.llm = prev.llm;
    info.llmSource = prev.llmSource ?? "declared";
  } else if (meta.llm && incoming) {
    info.llm = meta.llm;
    info.llmSource = incoming;
  }
  writeAtomic(file, JSON.stringify(info));
  if (identityDigest(info) !== identityDigest(prev)) {
    appendAudit(ws, { event: "seat-identity", seat: agent, pid: process.pid, identity: identityOf(info) });
  }
  return info;
}

function identityOf(info: Partial<AgentInfo>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...IDENTITY_KEYS, "llm", "llmSource"] as const) if (info[key] !== undefined) out[key] = info[key];
  return out;
}
function identityDigest(info: Partial<AgentInfo>): string {
  return crypto.createHash("sha256").update(canonical(identityOf(info))).digest("hex");
}

/**
 * Remove `name`'s seat record if this process holds it. Used when a process
 * renames itself, so the seat it handshook into does not linger beside the one
 * it chose — still reported alive, because the pid is the same.
 */
export function retireSeat(ws: string, name: string, pid: number = process.pid): boolean {
  assertName(name);
  const file = path.join(agentsDir(ws), `${name}.json`);
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8")) as AgentInfo;
    if (info.pid !== pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every registered seat, annotated with whether its process is still running.
 * A seat whose pid has gone is reported `alive: false` rather than hidden, so a
 * caller can tell "never joined" from "joined and left".
 */
export function listAgents(ws: string, opts: { doorbellSeats?: string[] } = {}): AgentInfo[] {
  ensureDirs(ws);
  // #84: the seats that are supposed to have a doorbell — the recorded
  // roo-family defaultSeats (same source doctor uses) — so a hook-woken seat
  // with no doorbell (claude, the bridge itself) is never falsely tagged.
  const doorbellSeatsSet = new Set(opts.doorbellSeats ?? []);
  // F20: the handle and declared workspace come from policy.json, not from a
  // heartbeat, so they cannot drift from the file the owner maintains.
  const pr = loadPolicy(ws);
  const policy = pr.error ? undefined : pr.policy;
  return fs
    .readdirSync(agentsDir(ws))
    .filter((f) => f.endsWith(".json") && !f.endsWith(".acked.json"))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(agentsDir(ws), f), "utf8")) as AgentInfo;
      } catch {
        return null;
      }
    })
    // Only seat records count. Anything else in agents/ — a stray or
    // half-migrated file — must not break every agent's whoami.
    .filter((a): a is AgentInfo => a !== null && typeof a === "object" && !Array.isArray(a) && typeof a.name === "string")
    .map((a) => ({
      ...a,
      alive: isPidAlive(a.pid),
      stale:
        typeof a.beatEveryMs === "number" && a.beatEveryMs > 0
          ? Date.now() - Date.parse(a.lastSeen) > STALE_AFTER_MISSED_BEATS * a.beatEveryMs
          : false,
      // #84: doorbell liveness comes from the doorbell's own heartbeat record,
      // never this seat record (an MCP-only seat is a dead doorbell). The
      // seatAlive fallback applies only to the seats that are supposed to have
      // a doorbell (the recorded roo-family defaultSeats) — a hook-woken seat
      // (claude, the bridge itself) is not supposed to have one.
      ...(doorbellSeatsSet.has(a.name) || readDoorbell(ws, a.name)
        ? { doorbell: doorbellState(ws, a.name, { seatAlive: doorbellSeatsSet.has(a.name) && isPidAlive(a.pid) }) ?? "idle" }
        : {}),
      ...(policy?.handles?.[a.name] ? { handle: policy.handles[a.name] } : {}),
      ...(readWake(ws, a.name) ? { wake: readWake(ws, a.name) } : {}),
      ...(a.wakeState ? { wakeState: a.wakeState } : {}),
      ...(policy?.workspace && policy.handles?.[a.name] ? { workspace: policy.workspace } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * v0.7.15 C: resolve a seat by id or by name. A name that matches exactly
 * one seat resolves; an AMBIGUOUS name (the same seat name on this mesh —
 * e.g. a peer's <alias>-<seat> whose friendly name collides) is refused
 * with the list of matching ids, never guessed. A seat id resolves
 * directly (seat_<ulid>).
 */
export function resolveSeat(ws: string, idOrName: string): AgentInfo {
  ensureDirs(ws);
  const all = listAgents(ws);
  // An exact seat id wins outright.
  const byId = all.find((a) => a.seatId === idOrName);
  if (byId) return byId;
  // An exact name match.
  const byName = all.filter((a) => a.name === idOrName || a.friendlyName === idOrName);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    const ids = byName.map((a) => `${a.name} (${a.seatId ?? "no id"})`).join(", ");
    throw new Error(`ambiguous seat name '${idOrName}': it matches ${byName.length} seats — ${ids}. Use the seat id (seat_...) instead; the bridge never guesses.`);
  }
  throw new Error(`no seat matches '${idOrName}'`);
}

// --- #84 part 2: the doorbell's own heartbeat --------------------------------
//
// The MCP seat record does NOT prove a live doorbell: the incident's worker
// seat was written by its MCP server (productVia "client-name") while the
// doorbell sat idle all day. Liveness is proven only by the record the
// doorbell itself writes — <ws>/.agent-bridge/doorbell/<seat>.json, holding
// the extension host's pid, the editor window and a timestamp, refreshed on
// every doorbell beat.

/** How long a doorbell heartbeat stays fresh: 3 missed beats at the default 5 s (#45 parity). */
export const DOORBELL_STALE_MS = 3 * 5000;

/** The doorbell heartbeat record: written only by the doorbell, never the MCP server. */
export interface DoorbellHeartbeat {
  seat: string;
  /** The extension host process that runs this seat's doorbell. */
  pid: number;
  /** The editor window the doorbell lives in (vscode.env.sessionId). */
  window: string;
  /** When the doorbell last beat, ISO. */
  at: string;
}

function doorbellDir(ws: string): string {
  return path.join(bridgeRoot(ws), "doorbell");
}

/**
 * Write (or refresh) this seat's doorbell heartbeat. Only the doorbell calls
 * this — never the MCP server — which is what makes the record trustworthy
 * evidence that a doorbell exists (#84).
 */
export function beatDoorbell(ws: string, seat: string, window: string, pid: number = process.pid, now: Date = new Date()): DoorbellHeartbeat {
  assertName(seat);
  fs.mkdirSync(doorbellDir(ws), { recursive: true });
  const hb: DoorbellHeartbeat = { seat, pid, window, at: now.toISOString() };
  writeAtomic(path.join(doorbellDir(ws), `${seat}.json`), JSON.stringify(hb));
  return hb;
}

/** Read this seat's doorbell heartbeat, if the doorbell ever wrote one. */
export function readDoorbell(ws: string, seat: string): DoorbellHeartbeat | undefined {
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(doorbellDir(ws), `${seat}.json`), "utf8")) as DoorbellHeartbeat;
    if (!hb || typeof hb !== "object" || typeof hb.seat !== "string") return undefined;
    return hb;
  } catch {
    return undefined;
  }
}

/**
 * True when the heartbeat is fresh enough to count as a live doorbell: the
 * extension host is running AND the last beat is within DOORBELL_STALE_MS.
 * A dead window leaves a stale record behind; a reused pid is covered by the
 * age check, which caps how long any single record can vouch.
 */
export function doorbellFresh(hb: DoorbellHeartbeat, now: number = Date.now()): boolean {
  if (!isPidAlive(hb.pid)) return false;
  const at = Date.parse(hb.at);
  return Number.isFinite(at) && now - at <= DOORBELL_STALE_MS;
}

/**
 * This seat's doorbell liveness for `agents` and doctor (#84): "live" only
 * when a fresh doorbell heartbeat exists; "idle" when the seat record is
 * being kept alive by something else (its MCP server) with no doorbell
 * heartbeat; undefined when there is nothing to say.
 */
export function doorbellState(
  ws: string,
  seat: string,
  opts: { seatAlive?: boolean; now?: number } = {},
): "live" | "idle" | undefined {
  const hb = readDoorbell(ws, seat);
  if (hb) return doorbellFresh(hb, opts.now) ? "live" : "idle";
  // No heartbeat the doorbell wrote: the seat is only as alive as whatever
  // else holds it (its MCP server) — never a doorbell (#84).
  return opts.seatAlive === true ? "idle" : undefined;
}

let lastStamp = 0;

export function sendMessage(
  ws: string,
  from: string,
  to: string,
  body: string,
  opts: { subject?: string; replyTo?: string; needs?: string[]; approvalHash?: string; id?: string; via?: string; generatedBy?: string; cc?: string[] } = {}
): Message {
  assertName(from, "sender");
  if (to !== "*") assertName(to, "recipient");
  if (to === from) throw new Error("cannot send a message to yourself");
  if (body.length === 0 || body.length > MAX_BODY) throw new Error(`body must be 1..${MAX_BODY} characters`);
  ensureDirs(ws);
  // F7a amendment: policy beats brief. A request whose declared needs the
  // recipient's policy forbids is never delivered; the sender is told at once
  // with a refusal naming the rule, so a worker never stalls on it.
  const pr = loadPolicy(ws);
  const policy = pr.error ? undefined : pr.policy;
  // #78: workers.files = "workspace-only". A brief to a worker (not the lead,
  // not a broadcast) naming an absolute path outside the workspace bounces
  // back to the sender, the same way a refused need does — the owner never
  // sees one-approval-at-a-time prompts for outside reads. The sender is told
  // to raise the outside work with the lead instead.
  let guardrailNote: string | undefined;
  if (to !== "*" && policy?.workers?.files === "workspace-only" && to !== policy.lead) {
    const approved = policy.workers?.allowedRoots ?? [];
    const outside = outsideWorkspacePath(ws, body, approved);
    if (outside) {
      const refusal = publish(ws, {
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        from: "agent-bridge",
        to: from,
        subject: "refused",
        refusal: true,
        body:
          `REFUSED by workspace policy (rule: workers.files = "workspace-only"): your request to ${to} names a path outside the workspace ("${outside}"). ` +
          `The request was not delivered. Fix: create the worktree and briefs inside the workspace and name those paths. ` +
          `If the work must happen elsewhere, ask the owner to approve the folder by adding it to workers.allowedRoots in policy.json` +
          `${policy.lead ? `, or raise it with the lead (${policy.lead}) as a bridge question` : ""}; do not send the worker there unapproved.`,
      });
      appendAudit(ws, {
        event: "message-refused",
        seat: from,
        pid: process.pid,
        to,
        rule: 'workers.files is "workspace-only"',
        refusalId: refusal.id,
      });
      return refusal;
    }
    guardrailNote =
      `Checked rule workers.files = "workspace-only": no absolute or home-relative path outside the workspace` +
      `${approved.length ? ` or an owner-approved folder (${approved.join(", ")})` : ""} was found. ` +
      `Relative paths such as ../x are not checked, so a pass is not proof the work stays inside the workspace.`;
  }
  if (opts.needs && opts.needs.length > 0 && to !== "*") {
    const refused = refusedNeed(policy, to, opts.needs);
    if (refused) {
      const refusal = publish(ws, {
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        from: "agent-bridge",
        to: from,
        subject: "refused",
        refusal: true,
        needs: opts.needs,
        body:
          `REFUSED by workspace policy: your request to ${to} needs "${refused.need}", but ${refused.rule}. ` +
          `The request was not delivered. Split the work, or ask the lead${policy?.lead ? ` (${policy.lead})` : ""} to do this part.`,
      });
      appendAudit(ws, {
        event: "message-refused",
        seat: from,
        pid: process.pid,
        to,
        needs: opts.needs,
        rule: refused.rule,
        refusalId: refusal.id,
      });
      return refusal;
    }
  }
  const cc = opts.cc?.filter((seat, index, list) => seat !== from && seat !== to && list.indexOf(seat) === index);
  for (const seat of cc ?? []) assertName(seat, "recipient");
  const fromHandle = handleFor(policy, from);
  const msg: Message = {
    // Mesh: an inbound message from a paired peer keeps its original id, so
    // replyTo, cancel and decide references match on both sides.
    id: opts.id ?? crypto.randomUUID(),
    ts: new Date().toISOString(),
    from,
    to,
    body,
    ...(cc?.length ? { cc } : {}),
    ...(opts.subject ? { subject: opts.subject } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(fromHandle ? { fromHandle } : {}),
    ...(opts.needs && opts.needs.length > 0 ? { needs: opts.needs } : {}),
    ...(guardrailNote ? { guardrailNote } : {}),
    ...(opts.approvalHash ? { approvalHash: opts.approvalHash } : {}),
    ...(opts.via ? { via: opts.via } : {}),
    ...(opts.generatedBy ? { generatedBy: opts.generatedBy } : {}),
  };
  const sent = publish(ws, msg);
  heartbeat(ws, from);
  appendAudit(ws, { event: "message-sent", seat: from, pid: process.pid, message: sent });
  // v0.7.0 Task 2 (#31): a request TO a seat is that seat's goal; a broadcast
  // is nobody's goal. The goal text is the first 500 chars of the body.
  if (to !== "*" && !opts.replyTo) {
    appendJournal(ws, to, { kind: "goal", task: sent.id, text: body.slice(0, 500), source: "bridge", refs: [sent.id] });
  }
  return sent;
}

/**
 * Mesh: a message the bridge itself writes (a delivery-failure notice), signed
 * as the bridge and never as a seat, like the CANCELLED reply. `replyTo` links
 * it to the request so a waiting `ask` resolves with it.
 */
export function bridgeNotice(ws: string, to: string, body: string, opts: { subject?: string; replyTo?: string } = {}): Message {
  assertName(to, "recipient");
  ensureDirs(ws);
  return publish(ws, {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from: BRIDGE_SEAT,
    to,
    ...(opts.subject ? { subject: opts.subject } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    generatedBy: BRIDGE_SEAT,
    body: body.slice(0, MAX_BODY),
  });
}

/** Write a message file: filename sorts chronologically; id suffix keeps it unique. */
function publish(ws: string, msg: Message): Message {
  // Two sends in one millisecond would otherwise sort by their random ids, so
  // this process's stamps never repeat or go backwards.
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  const file = path.join(messagesDir(ws), `${lastStamp.toString().padStart(15, "0")}-${msg.id}.json`);
  writeAtomic(file, JSON.stringify(msg));
  return msg;
}

export function allMessages(ws: string): Message[] {
  ensureDirs(ws);
  return fs
    .readdirSync(messagesDir(ws))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(messagesDir(ws), f), "utf8")) as Message;
      } catch {
        return null; // a partially written file cannot exist (atomic rename), but stay defensive
      }
    })
    .filter((m): m is Message => m !== null);
}

function ackFile(ws: string, agent: string): string {
  return path.join(agentsDir(ws), `${agent}.acked.json`);
}
function loadAcked(ws: string, agent: string): Set<string> {
  try {
    return new Set(JSON.parse(fs.readFileSync(ackFile(ws, agent), "utf8")) as string[]);
  } catch {
    return new Set();
  }
}
function saveAcked(ws: string, agent: string, acked: Set<string>): void {
  writeAtomic(ackFile(ws, agent), JSON.stringify([...acked]));
}

/** Unread messages addressed to `agent` (direct or broadcast, not sent by it), oldest first. */
export function readInbox(ws: string, agent: string, opts: { ack?: boolean; filter?: (m: Message) => boolean } = {}): Message[] {
  assertName(agent);
  const acked = loadAcked(ws, agent);
  // F4: a cancelled request is never new work, whatever the filter says.
  const unread = allMessages(ws).filter(
    (m) => !m.cancelled && (m.to === agent || m.to === "*" || m.cc?.includes(agent)) && m.from !== agent && !acked.has(m.id) && (!opts.filter || opts.filter(m))
  );
  // #59: queue priorities (drop/reorder/interrupt instruction) reorder delivery
  // within the direct requests; broadcasts keep their age order around them.
  const prio = loadQueuePriorities(ws, agent);
  if (Object.keys(prio).length > 0) {
    unread.sort((a, b) => {
      const pa = prio[a.id] ?? Number.MAX_SAFE_INTEGER;
      const pb = prio[b.id] ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return 0; // stable: same priority keeps the age order above
    });
  }
  if (opts.ack && unread.length > 0) {
    for (const m of unread) acked.add(m.id);
    saveAcked(ws, agent, acked);
    appendAudit(ws, { event: "message-read", seat: agent, pid: process.pid, messageIds: unread.map((m) => m.id) });
  }
  heartbeat(ws, agent);
  return unread;
}

/** What a queued request says when its own seat reads it early (#253). */
export const QUEUED_NOTE = "Queued: do not act on this now. The doorbell starts it as its own task once your current task has ended.";

/** A request a doorbell has still to start: the same set `queuedFor` and the doorbell read. */
const isQueuedRequest = (m: Message, seat: string) => m.to === seat && !m.replyTo && !m.refusal;

/**
 * The inbox as an agent reads it (read_inbox, wait_for_messages, CLI inbox).
 * #253: a seat with a live doorbell has its tasks started from its unread
 * requests, so marking those read emptied the queue and the work was never
 * started. They are shown, marked queued, and left unread; the doorbell marks
 * each one read when it starts it.
 */
export function readAsAgent(ws: string, agent: string, opts: { ack?: boolean; filter?: (m: Message) => boolean } = {}): (Message & { queued?: string })[] {
  if (doorbellState(ws, agent) !== "live") return readInbox(ws, agent, opts);
  const unread = readInbox(ws, agent, { filter: opts.filter });
  if (opts.ack) {
    const rest = new Set(unread.filter((m) => !isQueuedRequest(m, agent)).map((m) => m.id));
    if (rest.size > 0) readInbox(ws, agent, { ack: true, filter: (m) => rest.has(m.id) });
  }
  return unread.map((m) => (isQueuedRequest(m, agent) ? { ...m, queued: QUEUED_NOTE } : m));
}

/**
 * Resolve as soon as `agent` has unread messages matching `filter` (acknowledging
 * them), or with [] after `timeoutMs`. Wakes on fs.watch events, with a 1 s
 * polling fallback.
 */
// --- #175: the reply-hold file, shared by the CLI's ask/wait and the MCP ask ---
// The CLI's holdReply (#140) lived only in cli/agent-bridge.mjs, so an MCP
// `ask` (mailbox.ask, the server's own process) held nothing: while it waited,
// a CLI `watch` on the same seat could double-report the reply (#175). The
// hold now lives here, once, and every waiter uses it. The file records its
// pid AND its moment (`at`): a killed waiter leaves the file behind, and pid
// reuse (likely on Windows) would hold the reply for ever — so a hold older
// than the deadline is not a hold either, and sweepWaiting removes the stale
// files nothing else reads.

/** Where a seat's reply holds live: <ws>/.agent-bridge/waiting/<seat>/. */
export function waitingDir(ws: string, seat: string): string {
  return path.join(ws, ".agent-bridge", "waiting", seat);
}

/** #175: a hold file's maximum age before the sweep removes it (7 days). */
/** Only for hold files written before holds recorded an expiry. New holds always carry one. */
export const HOLD_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;

/** Record that THIS process holds the reply to `replyToId` for `seat`. Atomic (tmp file, then rename): a reader never sees a half-written hold. */
/** A hold lasts its waiter's own timeout plus this margin (#175 review). */
export const HOLD_MARGIN_MS = 60_000;

export function holdReply(ws: string, seat: string, replyToId: string, timeoutMs: number): string {
  // A hold with no finite timeout would last the legacy 7 days; refuse it (#175 review).
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("holdReply needs a finite, positive timeoutMs");
  const file = path.join(waitingDir(ws, seat), `${replyToId}.json`);
  fs.mkdirSync(waitingDir(ws, seat), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  // The hold expires at the waiter's own timeout plus a small margin, so a
  // killed waiter whose pid is reused holds the reply for minutes, not days.
  const expiresAt = Date.now() + timeoutMs + HOLD_MARGIN_MS;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), expiresAt }));
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return file;
}

/** Remove a hold (the waiter returned: reply, timeout, or error). */
export function releaseReply(ws: string, seat: string, replyToId: string): void {
  try { fs.unlinkSync(path.join(waitingDir(ws, seat), `${replyToId}.json`)); } catch { /* not held */ }
}

/**
 * Is this reply still held by a LIVE, FRESH waiter? A hold counts only when
 * its pid is alive (isPidAlive rejects a non-positive or non-integer pid) AND
 * its `at` is within HOLD_DEADLINE_MS — the killed-waiter and pid-reuse cases
 * the review named. A missing, unreadable, half-written or malformed file is
 * not a hold (fail open: the reply counts as unheld).
 */
export function replyHeldFor(ws: string, seat: string, replyToId: string): boolean {
  let h: { pid?: unknown; at?: unknown; expiresAt?: unknown };
  try {
    h = JSON.parse(fs.readFileSync(path.join(waitingDir(ws, seat), `${replyToId}.json`), "utf8"));
  } catch {
    return false; // not held (or unreadable): no live waiter
  }
  if (typeof h.pid !== "number" || !isPidAlive(h.pid)) return false;
  // A hold that recorded its waiter's timeout expires with it.
  if (typeof h.expiresAt === "number") return Date.now() < h.expiresAt;
  const at = typeof h.at === "string" ? Date.parse(h.at) : NaN;
  if (!Number.isFinite(at)) return false; // no recorded moment: fail open
  return Date.now() - at < HOLD_DEADLINE_MS;
}

/**
 * Remove every hold file under .agent-bridge/waiting/ that no longer counts:
 * a dead pid, a missing/invalid `at`, or a moment past the deadline. Nothing
 * else read these files' `at` before (#175), so they accumulated for ever.
 * Returns the removed file paths (empty when nothing was stale). A directory
 * that cannot be read is left alone (never fatal).
 */
export function sweepWaiting(ws: string): string[] {
  const removed: string[] = [];
  let seats: string[];
  try {
    seats = fs.readdirSync(path.join(ws, ".agent-bridge", "waiting"));
  } catch {
    return removed;
  }
  for (const seat of seats) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(ws, ".agent-bridge", "waiting", seat));
    } catch {
      continue;
    }
    for (const name of files) {
      const file = path.join(ws, ".agent-bridge", "waiting", seat, name);
      // The hold key is the file name without .json; a reply held for that
      // key still counts only while replyHeldFor says so.
      const key = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
      if (!key) continue;
      if (replyHeldFor(ws, seat, key)) continue;
      try { fs.unlinkSync(file); } catch { /* gone */ }
      removed.push(file);
    }
  }
  return removed;
}

export function waitForMessages(
  ws: string,
  agent: string,
  timeoutMs: number,
  filter?: (m: Message) => boolean
): Promise<Message[]> {
  ensureDirs(ws);
  return new Promise((resolve) => {
    let done = false;
    let watcher: fs.FSWatcher | undefined;
    const finish = (msgs: Message[]) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      watcher?.close();
      resolve(msgs);
    };
    const check = () => {
      if (done) return;
      // #253: a queued request stays unread, so it must not end the wait.
      const driven = doorbellState(ws, agent) === "live";
      const msgs = readAsAgent(ws, agent, {
        ack: true,
        filter: (m) => !(driven && isQueuedRequest(m, agent)) && (!filter || filter(m)),
      });
      if (msgs.length > 0) finish(msgs);
    };
    const poll = setInterval(check, 1000);
    const timer = setTimeout(() => finish([]), Math.max(0, timeoutMs));
    try {
      watcher = fs.watch(messagesDir(ws), () => check());
    } catch {
      /* polling fallback only */
    }
    check();
  });
}

/** Send to `to` and wait for its reply (a message with replyTo === sent id). */
export async function ask(
  ws: string,
  from: string,
  to: string,
  body: string,
  timeoutMs: number,
  subject?: string,
  needs?: string[]
) {
  if (to === "*") throw new Error("ask needs a single recipient, not a broadcast");
  const sent = sendMessage(ws, from, to, body, { subject, needs });
  if (sent.refusal) return { sent, reply: sent, refused: true as const };
  // #175: the MCP ask holds the reply to `sent` while it waits — the same
  // hold the CLI's ask/wait records — so a CLI `watch` on the same seat does
  // not double-report what this ask is about to receive. Released on every
  // exit path (reply or timeout) through the finally below.
  sweepWaiting(ws); // stale holds from killed waiters go before a new one is written
  holdReply(ws, from, sent.id, timeoutMs);
  try {
    // #41: a reply matches when it is from the addressee, OR from the bridge
    // itself (a bridge-generated CANCELLED reply, which is no longer signed as
    // the recipient seat). Either resolves the wait.
    const replies = await waitForMessages(ws, from, timeoutMs, (m) => m.replyTo === sent.id && (m.from === to || m.from === BRIDGE_SEAT));
    return { sent, reply: replies[0] ?? null };
  } finally {
    releaseReply(ws, from, sent.id); // #175: no longer holding it
  }
}

export function replyTo(ws: string, from: string, messageId: string, body: string, outcome: "done" | "abandoned" = "done"): Message {
  const original = allMessages(ws).find((m) => m.id === messageId);
  if (!original) throw new Error(`no message with id ${messageId}`);
  const replyId = crypto.randomUUID();
  // Claim before publish when a current envelope exists. Legacy requests with
  // no envelope preserve their historical reply/journal behavior.
  const claim = claimRequest(ws, from, messageId, outcome);
  if (claim === "already-closed" || claim === "failed") {
    throw new Error(claim === "already-closed" ? `request ${messageId} is already closed` : `could not close request ${messageId}; reply was not sent`);
  }
  const sent = sendMessage(ws, from, original.from, body, { replyTo: messageId, subject: original.subject, id: replyId });
  if (sent.refusal) {
    if (claim === "claimed") {
      const requestsDir = path.join(bridgeRoot(ws), "requests");
      try { fs.renameSync(path.join(requestsDir, `closed-${messageId}.json`), path.join(requestsDir, `${messageId}.json`)); } catch {}
    }
    throw new Error(`reply to request ${messageId} was refused: ${sent.body}`);
  }
  if (claim === "claimed") {
    appendJournal(ws, from, { kind: outcome, task: messageId, text: body.slice(0, 500), source: "bridge", refs: [sent.id] });
  } else if (claim === "no-envelope" && outcome === "done") {
    appendJournal(ws, from, { kind: "done", task: messageId, text: body.slice(0, 500), source: "bridge", refs: [sent.id] });
  }
  return sent;
}

// --- #120 (v0.7.12 Part B): the shared terminal close ------------------------
//
// A dispatched request's envelope lives at .agent-bridge/requests/<msgId>.json
// (written by the doorbell before startNewTask, #151). Every TERMINAL outcome
// for that request (the doorbell's finish, the server's replyTo-done, the
// doorbell's interrupt/abandon paths) closes it through this one function:
// the claim is fs.renameSync(<msgId>.json, closed-<msgId>.json) — atomic on
// POSIX — so of two closers racing on one request exactly one wins, appends
// exactly one terminal journal entry for the closing seat, and replaces the
// envelope with the tombstone closed-<msgId>.json. The tombstone STAYS (until
// the start-up sweep or the next sweep-worthy event): it is how a later
// closer tells "already closed" (no second terminal entry, no second reply
// claim) from "no envelope" (a request from before v0.7.12, or one never
// dispatched here — the pre-#120 fallback append still applies). The
// start-up sweep (#151) only considers `<uuid>.json` names, so the tombstone
// is never swept as an envelope and never resurrects the request.
export type CloseOutcome = "claimed" | "already-closed" | "no-envelope" | "failed";

/**
 * Claim a request's envelope and append its terminal journal entry.
 * - "claimed": this call won the rename; the entry was appended and the
 *   envelope replaced by the tombstone closed-<messageId>.json.
 * - "already-closed": the tombstone exists; nothing appended.
 * - "no-envelope": neither file exists (pre-v0.7.12 request, or one never
 *   dispatched here); the caller's fallback applies.
 * - "failed": the rename failed for another reason (logged); nothing
 *   appended — the caller treats it as not claimed, conservatively.
 */
function claimRequest(ws: string, seat: string, messageId: string, outcome: "done" | "abandoned"): CloseOutcome {
  const requestsDir = path.join(bridgeRoot(ws), "requests");
  const envelopeFile = path.join(requestsDir, `${messageId}.json`);
  const claimedFile = path.join(requestsDir, `closed-${messageId}.json`);
  try {
    fs.renameSync(envelopeFile, claimedFile); // the atomic claim
    return "claimed";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") return "no-envelope"; // no requests dir at all
    if (code === "ENOENT") {
      // No envelope: already closed (the tombstone proves it) or never had one.
      let tombstone = false;
      try { tombstone = fs.existsSync(claimedFile); } catch { /* unreadable: treat as closed */ tombstone = true; }
      if (tombstone) {
        appendAudit(ws, { event: "request-close-noop", seat, pid: process.pid, messageId, outcome, why: "already closed" });
        return "already-closed";
      }
      appendAudit(ws, { event: "request-close-noop", seat, pid: process.pid, messageId, outcome, why: "no envelope" });
      return "no-envelope";
    }
    appendAudit(ws, { event: "request-close-failed", seat, pid: process.pid, messageId, outcome, error: String((e as Error)?.message ?? e) });
    return "failed";
  }
}

export function requestClosed(ws: string, messageId: string): boolean {
  return fs.existsSync(path.join(bridgeRoot(ws), "requests", `closed-${messageId}.json`));
}

export function closeRequest(ws: string, seat: string, messageId: string, outcome: "done" | "abandoned", text: string, refs?: string[]): CloseOutcome {
  const claim = claimRequest(ws, seat, messageId, outcome);
  if (claim === "claimed" || (claim === "no-envelope" && outcome === "done")) {
    // This process claimed the request: exactly one terminal journal entry.
    appendJournal(ws, seat, { kind: outcome, task: messageId, text: text.slice(0, 500), source: "bridge", ...(refs !== undefined ? { refs } : {}) });
  }
  return claim;
}

// --- F4: cancel an in-flight or queued request (issue #25) ------------------
//
// Only the request's issuer or the human seat may cancel. "human" is the seat
// the CLI takes when a person runs it with no AGENT_BRIDGE_NAME: the owner at
// the keyboard outranks every agent. A cancelled request is never again
// delivered as new work, and the issuer gets exactly one CANCELLED reply,
// linked to the request so a waiting `ask` resolves with it. Every attempt —
// accepted or refused — is appended to the hash-chained audit trail.

/** The seat a human takes when acting through the CLI. */
export const HUMAN_SEAT = "human";

export function isHumanSeat(name: string): boolean {
  return name === HUMAN_SEAT;
}

export interface CancelResult {
  cancelled: boolean;
  message: Message;
  /** The CANCELLED reply sent to the issuer, when this call cancelled. */
  reply?: Message;
  /** True when the request was already cancelled (no second reply is sent). */
  already?: boolean;
}

function messageFile(ws: string, id: string): string | undefined {
  return fs
    .readdirSync(messagesDir(ws))
    .find((f) => f.endsWith(".json") && f.slice(0, -".json".length).endsWith(`-${id}`));
}

export function cancelRequest(ws: string, by: string, messageId: string, reason = "cancelled by requester"): CancelResult {
  assertName(by, "canceller");
  ensureDirs(ws);
  const msg = allMessages(ws).find((m) => m.id === messageId);
  if (!msg) throw new Error(`no message with id ${messageId}`);
  if (msg.cancelled) {
    appendAudit(ws, { event: "message-cancel-duplicate", seat: by, pid: process.pid, messageId });
    return { cancelled: false, already: true, message: msg };
  }
  if (by !== msg.from && !isHumanSeat(by)) {
    appendAudit(ws, { event: "message-cancel-refused", seat: by, pid: process.pid, messageId, issuer: msg.from });
    throw new Error(`only the request's issuer (${msg.from}) or the human seat can cancel message ${messageId}`);
  }
  const file = messageFile(ws, messageId);
  if (!file) throw new Error(`no message with id ${messageId}`);
  const now = new Date().toISOString();
  const cancelled: Message = { ...msg, cancelled: true, cancelledBy: by, cancelledAt: now, cancelReason: reason };
  writeAtomic(path.join(messagesDir(ws), file), JSON.stringify(cancelled));
  // Exactly one reply to the issuer, linked so a waiting ask() resolves with it.
  // #41: a bridge-generated message is signed by the bridge, never the
  // recipient seat — the doorbell never wrote this reply; rules v2.2 §9. The
  // generatedBy field marks it in the audit trail, and ask() accepts it as
  // the request's outcome because it matches on replyTo.
  const reply = publish(ws, {
    id: crypto.randomUUID(),
    ts: now,
    from: BRIDGE_SEAT,
    to: msg.from,
    subject: "cancelled",
    replyTo: msg.id,
    generatedBy: BRIDGE_SEAT,
    body: `CANCELLED: ${reason}`,
  });
  appendAudit(ws, { event: "message-cancelled", seat: by, pid: process.pid, messageId, reason, replyId: reply.id });
  // v0.7.0 Task 2 (#31): a cancelled request's goal is abandoned for its
  // addressee (whose goal it was).
  if (msg.to !== "*") {
    appendJournal(ws, msg.to, { kind: "abandoned", task: msg.id, text: `cancelled by ${by}: ${reason}`.slice(0, 500), source: "bridge", refs: [msg.id] });
  }
  return { cancelled: true, message: cancelled, reply };
}

// --- v0.7.1 #98: the repo layout — the main checkout and its worktrees -------
//
// Two data-loss incidents on 2026-10-31: a worker in the same window as the
// main checkout ran `git reset` there after removing its own worktree, and
// discarded the owner's uncommitted work. A reference-transaction guard cannot
// catch a reset that keeps HEAD in place, so the bridge itself must know which
// folder is the main checkout and refuse worker git there.

export interface GitLayout {
  /** The main checkout's absolute path (git worktree list's first entry). */
  main: string;
  /** Every worktree's absolute path, including the main checkout. */
  worktrees: string[];
}

/**
 * The git layout around `ws` (#98): the main checkout (the first entry of
 * `git worktree list`, git's own definition) and every worktree. Null when the
 * folder is not a git repo or git is unavailable — the guard then does
 * nothing, exactly as before.
 */
export function gitLayout(ws: string): GitLayout | null {
  try {
    // realpath first: on macOS a /var/folders path reaches git as
    // /private/var/folders, and a guard that compares the two spellings
    // never matches. Git reports realpaths, so the caller's folder must be
    // one too.
    let real = ws;
    try { real = fs.realpathSync(ws); } catch { /* keep the caller's spelling */ }
    const out = execFileSync(
      "git",
      ["-C", real, "worktree", "list", "--porcelain"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    const worktrees: string[] = [];
    for (const line of out.split("\n")) {
      // path.normalize: git prints forward slashes even on Windows (#98).
      if (line.startsWith("worktree ")) worktrees.push(path.normalize(line.slice("worktree ".length).trim()));
    }
    if (worktrees.length === 0) return null;
    return { main: worktrees[0], worktrees };
  } catch {
    return null; // not a repo, or git unavailable: no guard, no change
  }
}

/** The absolute paths a text names, as written (trailing punctuation dropped). */
function rawPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\s"'`]+/g)) out.push(m[0].replace(/[.,;:)\]]+$/, ""));
  return out;
}

/**
 * #135: the first worktree a text names that is not a main checkout, with its
 * own repo's main checkout. A named path (a folder or a file in it) resolves
 * to its own repo through git, so a worktree of a NESTED clone inside the
 * workspace (dev/agent-bridge-116, a worktree of dev/agent-bridge) is found
 * too — `gitLayout(ws)` only lists the workspace repo's worktrees. A main
 * checkout, the workspace's or a nested clone's, is never returned.
 *
 * #135 (2026-11-11 incident): a brief may name its working folder RELATIVELY
 * ("Work in the worktree dev/ab-c711") while naming absolute main-checkout
 * paths for other reasons. With `ws`, a relative token that resolves under
 * the workspace to an EXISTING folder gets the same toplevel check — the
 * brief is pinned to that worktree instead of refused for the main-checkout
 * paths it also names. A relative token counts only when
 * `path.join(ws, token)` exists as a folder, so prose never matches.
 */
export function namedWorktree(text: string, ws?: string): { worktree: string; main: string } | null {
  const seen = new Set<string>();
  for (const p of candidatePaths(text, ws)) {
    // The longest existing folder of the path: git -C needs a directory.
    let dir = p;
    for (;;) {
      try { if (fs.statSync(dir).isDirectory()) break; } catch { /* not there */ }
      const parent = path.dirname(dir);
      if (parent === dir) { dir = ""; break; }
      dir = parent;
    }
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    let top: string;
    try {
      top = path.normalize(execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim());
    } catch { continue; } // not in a repo
    const layout = gitLayout(top);
    if (!layout || samePath(top, layout.main)) continue;
    if (layout.worktrees.some((w) => samePath(w, top))) return { worktree: top, main: layout.main };
  }
  return null;
}

/**
 * #135: the absolute paths a text names, plus (when `ws` is given) every
 * workspace-RELATIVE token that resolves to an existing folder under it. A
 * token is relative when it contains a path separator but is neither an
 * absolute path nor a URL; only `path.join(ws, token)` folders are kept.
 */
function candidatePaths(text: string, ws?: string): string[] {
  const out = rawPaths(text);
  if (!ws) return out;
  for (const m of text.matchAll(/[^\s"'`]+/g)) {
    const token = m[0].replace(/[.,;:)\]]+$/, "");
    if (!token.includes("/")) continue; // no separator: not a path token
    if (path.isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token) || token.includes("://")) continue;
    let dir: string;
    try {
      dir = path.join(ws, token);
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch { continue; }
    out.push(dir);
  }
  return out;
}

/** Is `folder` the main checkout of the repo around `ws`? False when unknown. */
export function isMainCheckout(ws: string, folder: string): boolean {
  const layout = gitLayout(ws);
  return layout !== null && samePath(layout.main, folder);
}

/**
 * The rulebook §2 write commands (rules/worker-commands.md rev 7): the git
 * sub-commands that change refs, the index, the working tree or the config.
 * Listed from the rulebook's own deny set plus commit/add (a commit in the
 * main checkout stages the owner's uncommitted work into the worker's branch —
 * the second 2026-10-31 incident).
 */
const GIT_WRITE_SUBCOMMANDS = new Set([
  "push", "merge", "rebase", "reset", "tag", "checkout", "switch", "stash",
  "clean", "config", "mv", "rm", "add", "commit", "restore", "worktree",
  "apply", "am", "cherry-pick", "revert", "fetch", "pull", "clone", "init",
  "submodule", "filter-branch", "reflog",
]);

/**
 * #98: does a pending approval's text describe a git WRITE command whose
 * working folder is the main checkout? The prompt text is Zoo's
 * execute_command detail (its tool description: "The working directory to
 * execute the command in" — corpora/vendor/zoo-code/observed/command-matcher-3.93.md),
 * so it names the folder. Reads are never matched.
 */
export function isGitWriteInMainCheckout(ws: string, pendingText: string): boolean {
  const layout = gitLayout(ws);
  if (!layout) return false;
  // The pending text must name the main checkout (the working folder).
  if (!containsPath(pendingText, layout.main)) return false;
  // ...and hold a git write sub-command after ANY occurrence of the word
  // "git" (the prompt may read "Run git command in <dir>: git add -A", where
  // the first "git" is prose and the command follows). `git -C <dir>` is read
  // past, so -C cannot hide the sub-command (#135).
  let writes = 0;
  let scoped = 0;
  // #135 (2026-11-11): track every `cd <dir>` in the text by its index, so a
  // write is credited with the cd that scopes it — the LAST cd before the
  // write in the same chain, not any cd earlier in the text.
  const cds: { at: number; worktree: boolean }[] = [];
  for (const m of pendingText.matchAll(/(?:^|[;&|:\n]\s*|\bthen\s+|\bdo\s+)cd\s+("[^"]+"|'[^']+'|\S+)/g)) {
    const dir = m[1].replace(/^["']|["']$/g, "");
    // `cd` proves a scope only when it names a worktree (absolute or
    // workspace-relative, per namedWorktree); a `cd` to the main checkout or
    // anywhere else is recorded so it CANCELS an earlier worktree cd.
    cds.push({ at: m.index, worktree: namedWorktree(dir, ws) !== null });
  }
  for (const m of pendingText.matchAll(/\bgit(?:\s+-C\s+("[^"]+"|'[^']+'|\S+))?\s+([A-Za-z-]+)/g)) {
    if (!GIT_WRITE_SUBCOMMANDS.has(m[2].toLowerCase())) continue;
    writes++;
    // #135: Zoo's ask text does not show the command's cwd, so a worktree path
    // that is merely mentioned proves nothing. A write is known to run
    // outside the main checkout only when it is explicitly scoped with
    // `git -C <worktree>` (the workspace's own or a nested clone's), or the
    // last `cd` before it in the chain resolves to a worktree.
    const dir = m[1]?.replace(/^["']|["']$/g, "");
    if (dir) {
      // Lead review (2026-11-12): a write with -C is decided by the -C
      // directory ONLY — scoped when it is an absolute worktree path, NOT
      // scoped otherwise, and never by a cd: `cd <worktree> && git -C <main>
      // commit` writes in the main checkout despite the cd.
      if (path.isAbsolute(dir) && namedWorktree(dir, ws)) scoped++;
      continue;
    }
    // The nearest preceding cd: an intervening `cd` to somewhere else
    // cancels a worktree cd earlier in the chain.
    let nearestCd: { at: number; worktree: boolean } | null = null;
    for (const c of cds) {
      if (c.at >= m.index) break;
      nearestCd = c;
    }
    if (nearestCd && nearestCd.worktree) scoped++;
  }
  return writes > 0 && scoped < writes;
}

/**
 * One spelling for a path, for comparison only (#98 on Windows): the native
 * realpath of its longest existing prefix (which expands 8.3 short names such
 * as C:\Users\MARTIN~1 and /var -> /private/var), forward slashes, lower case,
 * no trailing slash. Git reports worktrees long-named with forward slashes,
 * while a request may name the same folder short-named with backslashes.
 */
function canonPath(p: string): string {
  let head = p;
  let tail = "";
  for (;;) {
    try {
      head = fs.realpathSync.native(head);
      break;
    } catch {
      const parent = path.dirname(head);
      if (parent === head) break;
      tail = path.join(path.basename(head), tail);
      head = parent;
    }
  }
  let s = (tail ? path.join(head, tail) : head).split("\\").join("/").toLowerCase();
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** The absolute paths a text names, each in canonPath's spelling. */
function namedPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\s"'`]+/g)) {
    out.push(canonPath(m[0].replace(/[.,;:)\]]+$/, "")));
  }
  return out;
}

/**
 * Does `text` contain `folder` as a path (a path separator or edge at each
 * end)? Exported for the doorbell's #98 worktree pin, so both sides agree.
 */
export function containsPath(text: string, folder: string): boolean {
  let at = text.toLowerCase().indexOf(folder.toLowerCase());
  while (at !== -1) {
    const before = at === 0 ? "/" : text[at - 1];
    const end = at + folder.length;
    const after = end >= text.length ? "/" : text[end];
    if ("\\/: \t\n\"'`".includes(before) || "\\/: \t\n\"'`".includes(after)) return true;
    at = text.toLowerCase().indexOf(folder.toLowerCase(), at + 1);
  }
  // #98 on Windows: the same folder spelled differently (short name, separators).
  const f = canonPath(folder);
  return namedPaths(text).some((t) => t === f || t.startsWith(`${f}/`));
}

/** Path equality across case, separators, trailing slashes and short names. */
function samePath(a: string, b: string): boolean {
  return canonPath(a) === canonPath(b);
}

// --- v0.6.6: the lead decides a worker's waiting approval -------------------
//
// The doorbell alerts the requester (and the lead) with the sha256 of the
// exact pending prompt (kind + full detail). decideApproval authorises the
// decision: only the request's issuer or the policy `lead` seat may decide;
// the doorbell applies it only while the prompt with that hash is still the
// one waiting. Every attempt — applied or refused — is audited.

/** The sha256 of the exact pending prompt: the kind plus the full detail. */
export function approvalHash(kind: string, detail: string): string {
  return crypto.createHash("sha256").update(`${kind}:${detail}`, "utf8").digest("hex");
}

export interface ApprovalResult {
  /** True when the doorbell pressed a button for this decision. */
  applied: boolean;
  /** "APPROVED …", "REJECTED …", "NOT APPLIED …" or "REFUSED: owner-only". */
  result: string;
  /** The requester's message id the decision was made for; null when a seat's prompt was decided by hash (no request). */
  requestId: string | null;
}

/** #194: the decision file's reason cap. The saved reason is the worker's
 * instruction (#181 delivers it as the rejection's feedback), so it is far
 * above the 500-character audit and journal caps; the marker names the cap. */
const DECISION_REASON_CAP = 4000;

/**
 * Record a decision on a request's pending approval and write the doorbell's
 * instruction. Authority: the issuer or the policy lead (the owner acts from
 * his own window; the human seat may decide too, as with cancel). The
 * instruction is a file the doorbell consumes on its next tick: the doorbell
 * owns the host API, this side only owns the mailbox and the audit.
 */
export function decideApproval(
  ws: string,
  by: string,
  requestId: string,
  decision: "approve" | "reject",
  hash: string,
  reason = ""
): ApprovalResult {
  assertName(by, "decider");
  ensureDirs(ws);
  const msg = allMessages(ws).find((m) => m.id === requestId);
  if (!msg) throw new Error(`no message with id ${requestId}`);
  const policy = loadPolicy(ws);
  const pol = policy.error ? undefined : policy.policy;
  const lead = pol?.lead;
  const issuer = msg.from;
  const authorised = by === issuer || by === lead || isHumanSeat(by);
  if (!authorised) {
    appendAudit(ws, { event: "approval-decide-refused", seat: by, pid: process.pid, messageId: requestId, issuer, lead, approvalHash: hash, reason: "not the issuer or the lead" });
    throw new Error(`only the request's issuer (${issuer}) or the policy lead${lead ? ` (${lead})` : ""} can decide message ${requestId}`);
  }
  if (decision !== "approve" && decision !== "reject") throw new Error(`decision must be "approve" or "reject", not "${decision}"`);
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error("approvalHash must be the sha256 from the approval alert");
  // The exact prompt the doorbell records while it waits. No record, or a
  // record whose hash differs, means the prompt has changed or gone: NOT
  // APPLIED, and nothing is pressed (an equality check on the hash).
  // #189: the NOT APPLIED result and the decider's message name what is
  // waiting NOW (kind, text truncated as the alerts truncate it, and the
  // approvalHash that would decide it), or say that nothing is pending —
  // the decider can re-decide at once instead of waiting for the next
  // alert.
  const pending = pendingText(ws, msg.to, requestId);
  if (pending === null || crypto.createHash("sha256").update(pending, "utf8").digest("hex") !== hash) {
    const why = pending === null
      ? `no pending approval is recorded for request ${requestId}`
      : `the prompt waiting now is not the one this decision was for (request ${requestId})`;
    const rec = pendingApprovalRecord(ws, msg.to);
    // v0.7.15 A3: never a bare "nothing is waiting". With no pending approval
    // for this request, the seat's prompt record may still show a prompt (an
    // interrupt instruction, a Zoo-started task): say so and list it.
    let visible: { kind?: string; text?: string } | null = null;
    if (!rec) {
      try { visible = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), `prompt-${msg.to}.json`), "utf8")); } catch { /* not recorded */ }
    }
    const waiting = rec && typeof rec.text === "string"
      ? `the prompt waiting now is a ${rec.kind} approval${rec.text.length > `${rec.kind}:`.length ? `: ${rec.text.slice(`${rec.kind}:`.length, `${rec.kind}:`.length + 400)}` : ""} (approvalHash ${crypto.createHash("sha256").update(rec.text, "utf8").digest("hex")})`
      : visible && typeof visible.text === "string"
        ? `could not match this request id to a waiting prompt; the prompt visible in ${msg.to}'s window is a ${visible.kind} approval: ${visible.text.slice(`${visible.kind}:`.length, `${visible.kind}:`.length + 400)} (approvalHash ${crypto.createHash("sha256").update(visible.text, "utf8").digest("hex")})`
        : "nothing is waiting for this seat now";
    try {
      sendMessage(ws, msg.to, by, `DECISION NOT APPLIED: ${why}; nothing was pressed. ${waiting}.`, { subject: "decision-not-applied" });
    } catch { /* the mailbox note is best-effort; the result still says it */ }
    return { applied: false, result: `NOT APPLIED: ${why}; nothing was pressed. ${waiting}.`, requestId };
  }
  // #178: a press on this exact prompt is still awaiting its confirmation
  // (the doorbell's record keeps a pressedAt marker for up to
  // AGENT_BRIDGE_PRESS_CONFIRM_MS). A second decision would press the button
  // again — refused until the watch settles; NOT CONFIRMED takes the marker
  // off and the same hash can decide again.
  if (pendingRecordHasPress(ws, msg.to, requestId)) {
    return { applied: false, result: `NOT APPLIED: a press on this prompt is still awaiting its confirmation (request ${requestId}); nothing was pressed again. Wait for the press to be confirmed or reported PRESS NOT CONFIRMED, then decide again with the same hash.`, requestId };
  }
  // Commands on the policy's owner-only list are never pressed, whoever asks.
  if (ownerOnly(pending, pol?.approvals?.ownerOnly)) {
    appendAudit(ws, { event: "approval-decide-refused", seat: by, pid: process.pid, messageId: requestId, approvalHash: hash, reason: "owner-only command" });
    return { applied: false, result: `REFUSED: owner-only: ${pending}`, requestId };
  }
  // #98: approving a git WRITE command whose working folder is the main
  // checkout is refused, whoever asks. The incidents of 2026-10-31: `git
  // reset` in the main checkout kept HEAD in place and discarded the owner's
  // uncommitted work — a reference-transaction guard cannot catch it, so the
  // decision itself is refused. Reads (status, log, diff…) are untouched, and
  // workers whose policy forbids git entirely (workers.git none) are already
  // covered by the rulebook.
  if (decision === "approve" && isGitWriteInMainCheckout(ws, pending)) {
    const layout = gitLayout(ws);
    appendAudit(ws, {
      event: "approval-decide-refused-main-checkout",
      seat: by,
      pid: process.pid,
      messageId: requestId,
      approvalHash: hash,
      ...(layout ? { main: layout.main } : {}),
    });
    return {
      applied: false,
      result:
        `REFUSED: the pending command would write git in the main checkout${layout ? ` (${layout.main})` : ""}, where the owner's uncommitted work lives (#98); nothing was pressed. ` +
          `Run it in the worker's own worktree instead.`,
      requestId,
    };
  }
  // The doorbell's instruction, consumed on its next tick.
  const decisionFile = path.join(bridgeRoot(ws), `decision-${msg.to}.json`);
  // #194: the decision file's reason is the worker's instruction (#181
  // delivers it as the rejection's feedback), so it is kept whole, up to a
  // generous cap that stops a runaway string bloating the file. Over the cap
  // the saved text ends with a plain marker naming it, so the worker and the
  // decider both see that something was cut. The audit and journal caps stay
  // at 500 — those are records, not instructions.
  const savedReason = reason.length > DECISION_REASON_CAP
    ? `${reason.slice(0, DECISION_REASON_CAP)}[reason cut at ${DECISION_REASON_CAP} characters]`
    : reason;
  writeAtomic(decisionFile, JSON.stringify({ requestId, decision, hash, reason: savedReason, by, at: new Date().toISOString() }));
  const what = decision === "approve" ? "APPROVED" : "REJECTED";
  appendAudit(ws, { event: "approval-decided", seat: by, pid: process.pid, messageId: requestId, decision, approvalHash: hash, reason: reason.slice(0, 500) });
  appendJournal(ws, msg.to, { kind: "decision", task: requestId, text: `${what} by ${by}${reason ? `: ${reason}` : ""} (hash ${hash.slice(0, 12)})`.slice(0, 500), source: "bridge", data: { decision, hash, by } });
  return {
    applied: true,
    // savedReason already ends with the cut marker when the cap was hit, so
    // the result says it was cut without appending the marker a second time.
    result: `${what} by ${by}${reason ? `: ${savedReason}` : ""}; the doorbell presses ${decision === "approve" ? "approve" : "reject"} when the waiting prompt still matches hash ${hash.slice(0, 12)}`,
    requestId,
  };
}

/**
 * v0.7.15 A2: decide the seat's CURRENT prompt by seat, for prompts that
 * have no bridged request behind them (a Zoo-started task, an interrupt
 * instruction). Authority: the policy lead or the human seat only — a seat
 * never decides its own prompt (the issuer path uses decideApproval).
 * Reads prompt-<seat>.json, matches by hash, and writes decision-<seat>.json
 * with requestId null, which the doorbell applies to the CURRENT prompt
 * when the hash matches. NOT APPLIED results name the prompt waiting now.
 */
export function decideSeatApproval(
  ws: string,
  by: string,
  seat: string,
  decision: "approve" | "reject",
  hash: string,
  reason = ""
): ApprovalResult {
  assertName(by, "decider");
  assertName(seat, "seat");
  if (by === seat) {
    appendAudit(ws, { event: "approval-decide-refused", seat: by, pid: process.pid, targetSeat: seat, approvalHash: hash, reason: "a seat cannot decide its own prompt" });
    throw new Error(`a seat (${seat}) cannot decide its own prompt; the lead or the human seat decides it`);
  }
  ensureDirs(ws);
  const policy = loadPolicy(ws);
  const pol = policy.error ? undefined : policy.policy;
  const lead = pol?.lead;
  if (!(isHumanSeat(by) || (lead !== undefined && by === lead))) {
    appendAudit(ws, { event: "approval-decide-refused", seat: by, pid: process.pid, targetSeat: seat, approvalHash: hash, reason: "not the lead" });
    throw new Error(`only the policy lead${lead ? ` (${lead})` : ""} or the human seat can decide ${seat}'s prompt`);
  }
  if (decision !== "approve" && decision !== "reject") throw new Error(`decision must be "approve" or "reject", not "${decision}"`);
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error("approvalHash must be the sha256 from the prompt record");
  // The seat's prompt record (window truth). No record, or a hash that
  // differs, is NOT APPLIED — and the result names the prompt waiting now.
  let rec: { kind?: string; text?: string } | null = null;
  try {
    rec = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), `prompt-${seat}.json`), "utf8"));
  } catch { /* not recorded */ }
  const waiting = rec && typeof rec.text === "string" && typeof rec.kind === "string"
    ? `the prompt waiting now is a ${rec.kind} approval${rec.text.length > `${rec.kind}:`.length ? `: ${rec.text.slice(`${rec.kind}:`.length, `${rec.kind}:`.length + 400)}` : ""} (approvalHash ${crypto.createHash("sha256").update(rec.text, "utf8").digest("hex")})`
    : "nothing is waiting for this seat now";
  if (!rec || typeof rec.text !== "string" || crypto.createHash("sha256").update(rec.text, "utf8").digest("hex") !== hash) {
    return { applied: false, result: `NOT APPLIED: could not match this hash to ${seat}'s waiting prompt; nothing was pressed. ${waiting}.`, requestId: null };
  }
  if (ownerOnly(rec.text, pol?.approvals?.ownerOnly)) {
    appendAudit(ws, { event: "approval-decide-refused", seat: by, pid: process.pid, targetSeat: seat, approvalHash: hash, reason: "owner-only command" });
    return { applied: false, result: `REFUSED: owner-only: ${rec.text}`, requestId: null };
  }
  const savedReason = reason.length > DECISION_REASON_CAP
    ? `${reason.slice(0, DECISION_REASON_CAP)}[reason cut at ${DECISION_REASON_CAP} characters]`
    : reason;
  // The doorbell's instruction, consumed on its next tick. requestId null
  // tells it to apply the decision to the CURRENT prompt by hash.
  writeAtomic(path.join(bridgeRoot(ws), `decision-${seat}.json`), JSON.stringify({ requestId: null, decision, hash, reason: savedReason, by, at: new Date().toISOString() }));
  const what = decision === "approve" ? "APPROVED" : "REJECTED";
  appendAudit(ws, { event: "approval-decided", seat: by, pid: process.pid, targetSeat: seat, decision, approvalHash: hash, reason: reason.slice(0, 500) });
  appendJournal(ws, seat, { kind: "decision", text: `${what} by ${by}${reason ? `: ${reason}` : ""} (by seat, hash ${hash.slice(0, 12)})`.slice(0, 500), source: "bridge", data: { decision, hash, by, bySeat: true } });
  return {
    applied: true,
    result: `${what} by ${by}${reason ? `: ${savedReason}` : ""}; the doorbell presses ${decision === "approve" ? "approve" : "reject"} when ${seat}'s waiting prompt still matches hash ${hash.slice(0, 12)}`,
    requestId: null,
  };
}

/** #178: does the seat's recorded pending prompt for a request carry a press awaiting confirmation? */
function pendingRecordHasPress(ws: string, seat: string, requestId: string): boolean {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), `approval-${seat}.json`), "utf8"));
    return Boolean(rec && rec.requestId === requestId && typeof rec.pressedAt === "number");
  } catch {
    return false;
  }
}
/** The exact pending prompt text the doorbell recorded for a seat's request. */
function pendingText(ws: string, seat: string, requestId: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), `approval-${seat}.json`), "utf8"));
    if (rec && rec.requestId === requestId && typeof rec.text === "string") return rec.text;
  } catch { /* not recorded */ }
  return null;
}

/** #189: the pending approval the doorbell last recorded for a seat, whatever
 * request it belongs to — the prompt that is waiting NOW, or null. */
function pendingApprovalRecord(ws: string, seat: string): { kind: string; text: string; [k: string]: unknown } | null {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), `approval-${seat}.json`), "utf8"));
    if (rec && typeof rec.text === "string") return rec;
  } catch { /* not recorded */ }
  return null;
}

/**
 * v0.6.6: is the pending prompt on the owner's never-press list? The list is
 * policy.json `approvals.ownerOnly`, written by the owner; empty by default,
 * because the owner delegated approval to the lead (2026-10-30: "I do not want
 * to constrain Claude from working on my behalf so the rules need to allow
 * this"). §3 justification for the text check: it is a prefix test of the
 * exact recorded prompt against strings the owner wrote, not classification;
 * no library parses a shell command's leading words for us more simply.
 */
export function ownerOnly(commandText: string, list: readonly string[] = []): boolean {
  if (!list.length) return false;
  // The recorded prompt is "kind:detail"; the command is the detail after the
  // first colon (a kind never contains one).
  const colon = commandText.indexOf(":");
  const cmd = (colon >= 0 ? commandText.slice(colon + 1) : commandText).trim();
  return list.some((entry) => entry.startsWith("-") ? cmd.includes(entry) : cmd === entry || cmd.startsWith(`${entry} `));
}

// --- v0.7.1 #86 + #88: reload and update_check over the bridge -------------
//
// The same authority as decide and interrupt (#86's wording): the policy lead
// or the human seat, never a peer, every attempt audited. Both write an
// instruction file the doorbell consumes on its next tick — the doorbell owns
// the editor, this side owns the mailbox and the audit.

/** Who may act at lead level here: the policy lead or the human seat. */
function leadAuthority(ws: string, by: string): { ok: boolean; lead?: string } {
  const pr = loadPolicy(ws);
  const policy = pr.error ? undefined : pr.policy;
  const lead = policy?.lead;
  return { ok: isHumanSeat(by) || (lead !== undefined && by === lead), lead };
}

function leadRefusal(action: string, by: string, lead?: string): Error {
  return new Error(`only the policy lead${lead ? ` (${lead})` : ""} or the human seat can ${action} (asked by ${by})`);
}

export interface ReloadResult {
  applied: boolean;
  by: string;
  target: string;
  reason: string;
}

/** The doorbell's reload instruction for a seat, consumed on its next tick (#88a). */
function reloadFile(ws: string, seat: string): string {
  return path.join(bridgeRoot(ws), `reload-${seat}.json`);
}

/**
 * #88 (a): a lead-only reload request over the bridge. Writes the doorbell's
 * instruction to reload its own window; v0.7.0's journal and auto-resume bring
 * the worker's task back. Breaks the deadlock where the no-prompt update
 * reload waits for an idle worker whose approval only the new release's
 * `decide` could answer.
 */
export function reloadSeat(ws: string, by: string, seat: string, reason = "reload requested over the bridge"): ReloadResult {
  assertName(by, "reloader");
  assertName(seat, "target");
  ensureDirs(ws);
  const { ok, lead } = leadAuthority(ws, by);
  if (!ok) {
    appendAudit(ws, { event: "seat-reload-refused", seat: by, pid: process.pid, target: seat, ...(lead ? { lead } : {}) });
    throw leadRefusal("reload a seat's window", by, lead);
  }
  writeAtomic(
    reloadFile(ws, seat),
    JSON.stringify({ by, reason: reason.slice(0, 500), at: new Date().toISOString() }),
  );
  appendAudit(ws, {
    event: "seat-reload",
    seat: by,
    pid: process.pid,
    target: seat,
    reason: reason.slice(0, 500),
  });
  return { applied: true, by, target: seat, reason };
}

export interface UpdateCheckResult {
  requested: boolean;
  by: string;
  /** Why a request already in progress was not requested again. */
  note?: string;
}

/** The doorbell's update-check request, consumed on its next tick (#86). */
function updateCheckFile(ws: string): string {
  return path.join(bridgeRoot(ws), "update-check.json");
}

/**
 * #86: a lead-only update check over the bridge. Writes the request the
 * doorbell's updater picks up on its next tick and runs once (checkForUpdates
 * with force=true); a request already pending is not run twice. No new update
 * path is added — the same updater, staged tests and rollback run.
 */
export function requestUpdateCheck(ws: string, by: string): UpdateCheckResult {
  assertName(by, "requester");
  ensureDirs(ws);
  const { ok, lead } = leadAuthority(ws, by);
  if (!ok) {
    appendAudit(ws, { event: "update-check-refused", seat: by, pid: process.pid, ...(lead ? { lead } : {}) });
    throw leadRefusal("request an update check", by, lead);
  }
  const file = updateCheckFile(ws);
  if (fs.existsSync(file)) {
    // A check already in progress is not run twice (#86 test list).
    return { requested: false, by, note: "an update check is already waiting for the doorbell's next tick" };
  }
  writeAtomic(file, JSON.stringify({ by, at: new Date().toISOString() }));
  appendAudit(ws, { event: "update-check-requested", seat: by, pid: process.pid });
  return { requested: true, by };
}

/**
 * #86 (owner, 2026-10-31: "I have no console or ui way of checking agent
 * bridge updates or configuration"): one plain per-machine status report the
 * lead can relay to the owner — the installed version and the workspace's
 * runtime version, the last update check and its result, the doorbell state
 * per seat, and the policy lead with the approved rulebook's sha. Pure reads;
 * nothing is executed here. Any seat may read it (it discloses no messages),
 * the same authority as whoami.
 */
export interface BridgeStatus {
  serverVersion: string;
  workspace: string;
  runtime?: { version: string };
  lastUpdateCheck?: { at: string; result?: string; status?: string; version?: string };
  updateCheckWaiting?: boolean;
  seats: Array<{ name: string; alive: boolean; doorbell?: string; product?: string; inflight?: AgentInfo["inflight"]; pendingApproval?: { requestId: string; hash: string; ageMinutes: number }; orphanApprovals?: Array<{ requestId?: string; hash: string; ageMinutes: number }> }>;
  orphanApprovals?: Array<{ seat: string; requestId?: string; hash: string; ageMinutes: number }>;
  policy: { lead?: string; commandsHash?: string };
}
export function bridgeStatus(ws: string): BridgeStatus {
  // The runtime version: the newest release folder under the workspace runtime.
  let runtime: { version: string } | undefined;
  try {
    const root = path.join(bridgeRoot(ws), "runtime");
    const dirs = fs.readdirSync(root)
      .filter((d) => /^\d+\.\d+\.\d+$/.test(d))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (dirs.length > 0) runtime = { version: dirs[dirs.length - 1] };
  } catch { /* no runtime yet */ }
  // The last update check: the updater's state record, when one exists.
  let lastUpdateCheck: BridgeStatus["lastUpdateCheck"];
  try {
    const state = JSON.parse(fs.readFileSync(path.join(bridgeRoot(ws), "runtime", "update-state.json"), "utf8")) as { at?: string; result?: string; status?: string; version?: string };
    lastUpdateCheck = { at: state.at ?? "", ...(state.result ? { result: state.result } : {}), ...(state.status ? { status: state.status } : {}), ...(state.version ? { version: state.version } : {}) };
  } catch { /* no state yet */ }
  const updateCheckWaiting = fs.existsSync(updateCheckFile(ws));
  // The seats with their doorbell state, from the mailbox's own records.
  const now = Date.now();
  const seats = listAgents(ws).map((a) => {
    const file = path.join(bridgeRoot(ws), `approval-${a.name}.json`);
    let rec: Record<string, unknown> | undefined;
    try { rec = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>; } catch {}
    const promptText = typeof rec?.text === "string" ? rec.text : "";
    const createdAt = typeof rec?.askTs === "number" ? rec.askTs : typeof rec?.createdAt === "number" ? rec.createdAt : undefined;
    const ageMinutes = createdAt === undefined ? 0 : Math.max(0, Math.floor((now - createdAt) / 60_000));
    const approval = rec && typeof rec.requestId === "string" && promptText
      ? { requestId: rec.requestId, hash: crypto.createHash("sha256").update(promptText, "utf8").digest("hex"), ageMinutes }
      : undefined;
    return {
      name: a.name,
      alive: !!a.alive,
      ...(a.doorbell ? { doorbell: a.doorbell } : {}),
      ...(a.product ? { product: a.product } : {}),
      ...(a.inflight ? { inflight: a.inflight } : {}),
      ...(a.wakeState ? { wakeState: a.wakeState } : {}),
      ...(approval ? { pendingApproval: approval } : {}),
      ...(approval && !a.inflight ? { orphanApprovals: [approval] } : {}),
    };
  });
  const orphanApprovals = seats.flatMap((seat) => (seat.orphanApprovals ?? []).map((approval) => ({ seat: seat.name, ...approval })));
  const pr = loadPolicy(ws);
  const cHash = pr.error ? undefined : commandsHash(pr.policy);
  // The server's version, from server/package.json (the same source
  // index.ts's serverVersion reads; read here directly to avoid the cycle).
  let version = "0.0.0";
  try {
    version = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch { /* unreadable: 0.0.0 */ }
  return {
    serverVersion: version,
    workspace: ws,
    ...(runtime ? { runtime } : {}),
    ...(lastUpdateCheck ? { lastUpdateCheck } : {}),
    ...(updateCheckWaiting ? { updateCheckWaiting } : {}),
    seats,
    ...(orphanApprovals.length ? { orphanApprovals } : {}),
    policy: { ...(pr.policy?.lead ? { lead: pr.policy.lead } : {}), ...(cHash ? { commandsHash: cHash } : {}) },
  };
}

// --- #59: interrupt and queue control ---------------------------------------
//
// A seat with the right (the policy `lead`, a seat in the target's
// `interruptibleBy` list, or the human seat) can interrupt a worker: stop its
// running host task, hand it one "next" instruction ahead of anything queued,
// and list, drop or reorder its queue — including requests other seats sent.
// Authority is never self-granted (a seat cannot list itself, and the policy
// validator rejects a self-entry), every attempt is audited in the hash chain,
// and each dropped request tells its requester exactly once.

/** Who may interrupt `seat` here: lead, interruptibleBy or the human seat — never the seat itself. */
function mayInterrupt(ws: string, by: string, seat: string): { ok: boolean; lead?: string } {
  const pr = loadPolicy(ws);
  const policy = pr.error ? undefined : pr.policy;
  const lead = policy?.lead;
  const ok =
    by !== seat &&
    (isHumanSeat(by) || (lead !== undefined && by === lead) || (policy?.interruptibleBy?.[seat] ?? []).includes(by));
  return { ok, lead };
}

function interruptRefusal(by: string, seat: string, lead?: string): Error {
  return new Error(
    `only the policy lead${lead ? ` (${lead})` : ""}, a seat in ${seat}'s interruptibleBy list, or the human seat can interrupt ${seat}`,
  );
}

/** The doorbell's stop instruction for a seat, consumed on its next tick. */
function interruptFile(ws: string, seat: string): string {
  return path.join(bridgeRoot(ws), `interrupt-${seat}.json`);
}

// Queue priorities: <bridgeRoot>/queue-<seat>.json maps message id -> priority
// (lower runs sooner). Unprioritised messages keep their file (timestamp)
// order after every prioritised one; the sort in readInbox/queuedFor is stable.
function queueFile(ws: string, seat: string): string {
  return path.join(bridgeRoot(ws), `queue-${seat}.json`);
}
function loadQueuePriorities(ws: string, seat: string): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(queueFile(ws, seat), "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}
function saveQueuePriorities(ws: string, seat: string, map: Record<string, number>): void {
  writeAtomic(queueFile(ws, seat), JSON.stringify(map));
}

/** A queued request with its queue position, when it has one. */
export type QueuedMessage = Message & { queuePriority?: number };

/** The requests waiting for `seat`, in delivery order (priority, then age). */
export function queuedFor(ws: string, seat: string): QueuedMessage[] {
  assertName(seat);
  const prio = loadQueuePriorities(ws, seat);
  const acked = loadAcked(ws, seat);
  return allMessages(ws)
    .filter((m) => !m.cancelled && m.to === seat && !m.replyTo && !m.refusal && !acked.has(m.id))
    .map((m): QueuedMessage => (prio[m.id] !== undefined ? { ...m, queuePriority: prio[m.id] } : m))
    .sort((a, b) => (a.queuePriority ?? Number.MAX_SAFE_INTEGER) - (b.queuePriority ?? Number.MAX_SAFE_INTEGER));
}

export interface QueueEntry {
  id: string;
  from: string;
  to: string;
  ts: string;
  preview: string;
  subject?: string;
  queuePriority?: number;
  /** #108: minutes this request has waited in the queue (from ts, never persisted). */
  ageMinutes: number;
}

/** List a seat's queue. The interrupters, and the seat itself, may see it. */
export function listQueue(ws: string, by: string, seat: string): QueueEntry[] {
  assertName(by, "lister");
  assertName(seat, "target");
  ensureDirs(ws);
  if (!mayInterrupt(ws, by, seat).ok && by !== seat) {
    throw new Error(`only the policy lead, a seat in ${seat}'s interruptibleBy list, or ${seat} itself can list ${seat}'s queue`);
  }
  return queuedFor(ws, seat).map((m) => ({
    id: m.id,
    from: m.from,
    to: m.to,
    ts: m.ts,
    preview: m.body.slice(0, 200),
    // #108: the queue's age — how long each waiting request has waited.
    ageMinutes: Math.max(0, Math.round((Date.now() - new Date(m.ts).getTime()) / 60000)),
    ...(m.subject ? { subject: m.subject } : {}),
    ...(m.queuePriority !== undefined ? { queuePriority: m.queuePriority } : {}),
  }));
}

export interface InterruptResult {
  applied: boolean;
  by: string;
  target: string;
  reason: string;
  /** The instruction message queued ahead of everything, when one was given. */
  instructionId?: string;
  /** How many requests (including the instruction) now wait for the seat. */
  queued: number;
}

/**
 * Interrupt a worker seat: write the doorbell's stop instruction, and queue
 * the one "next" instruction ahead of anything the seat already has. The
 * doorbell stops the running host task on its next tick — whichever request
 * started it, including a delegated subtask or a task the owner started.
 */
export function interruptSeat(ws: string, by: string, seat: string, reason = "interrupted", instruction = ""): InterruptResult {
  assertName(by, "interrupter");
  assertName(seat, "target");
  ensureDirs(ws);
  const { ok, lead } = mayInterrupt(ws, by, seat);
  if (!ok) {
    appendAudit(ws, { event: "interrupt-refused", seat: by, pid: process.pid, target: seat, ...(lead ? { lead } : {}) });
    throw interruptRefusal(by, seat, lead);
  }
  let instructionId: string | undefined;
  if (typeof instruction === "string" && instruction.trim().length > 0) {
    const sent = sendMessage(ws, by, seat, instruction, { subject: "interrupt" });
    const map = loadQueuePriorities(ws, seat);
    // The instruction runs before everything: a priority below every existing one.
    const values = Object.values(map);
    map[sent.id] = (values.length ? Math.min(0, ...values) : 0) - 1;
    saveQueuePriorities(ws, seat, map);
    instructionId = sent.id;
  }
  writeAtomic(
    interruptFile(ws, seat),
    JSON.stringify({ by, reason: reason.slice(0, 500), at: new Date().toISOString(), ...(instructionId ? { instructionId } : {}) }),
  );
  appendAudit(ws, {
    event: "seat-interrupted",
    seat: by,
    pid: process.pid,
    target: seat,
    reason: reason.slice(0, 500),
    ...(instructionId ? { instructionId } : {}),
  });
  return { applied: true, by, target: seat, reason, ...(instructionId ? { instructionId } : {}), queued: queuedFor(ws, seat).length };
}

export interface DropResult {
  dropped: boolean;
  message: Message;
  /** The one QUEUED REQUEST DROPPED reply sent to the requester, when dropped. */
  reply?: Message;
  /** True when the request was already dropped (no second reply). */
  already?: boolean;
}

/** Drop one request from a seat's queue; its requester is told exactly once. */
export function dropQueued(ws: string, by: string, seat: string, messageId: string, reason = "dropped from the queue"): DropResult {
  assertName(by, "dropper");
  assertName(seat, "target");
  ensureDirs(ws);
  const { ok, lead } = mayInterrupt(ws, by, seat);
  if (!ok) {
    appendAudit(ws, { event: "interrupt-refused", seat: by, pid: process.pid, target: seat, action: "queue-drop", messageId, ...(lead ? { lead } : {}) });
    throw interruptRefusal(by, seat, lead);
  }
  const msg = allMessages(ws).find((m) => m.id === messageId);
  if (!msg) throw new Error(`no message with id ${messageId}`);
  if (msg.cancelled) {
    appendAudit(ws, { event: "queue-drop-duplicate", seat: by, pid: process.pid, target: seat, messageId });
    return { dropped: false, already: true, message: msg };
  }
  if (msg.to !== seat || msg.replyTo || msg.refusal) {
    throw new Error(`message ${messageId} is not waiting in ${seat}'s queue`);
  }
  if (loadAcked(ws, seat).has(messageId)) {
    throw new Error(`message ${messageId} is not waiting in ${seat}'s queue (already picked up)`);
  }
  const file = messageFile(ws, messageId);
  if (!file) throw new Error(`no message with id ${messageId}`);
  const now = new Date().toISOString();
  const dropped: Message = { ...msg, cancelled: true, cancelledBy: by, cancelledAt: now, cancelReason: `dropped from ${seat}'s queue by ${by}: ${reason}` };
  writeAtomic(path.join(messagesDir(ws), file), JSON.stringify(dropped));
  // Exactly one reply to the requester, linked so a waiting ask() resolves.
  const reply = publish(ws, {
    id: crypto.randomUUID(),
    ts: now,
    from: BRIDGE_SEAT,
    to: msg.from,
    subject: "dropped",
    replyTo: msg.id,
    generatedBy: BRIDGE_SEAT,
    body: `QUEUED REQUEST DROPPED by ${by}: ${reason}`,
  });
  appendAudit(ws, { event: "queue-drop", seat: by, pid: process.pid, target: seat, messageId, issuer: msg.from, reason: reason.slice(0, 500), replyId: reply.id });
  appendJournal(ws, seat, { kind: "abandoned", task: msg.id, text: `dropped from queue by ${by}: ${reason}`.slice(0, 500), source: "bridge", refs: [msg.id] });
  return { dropped: true, message: dropped, reply };
}

export interface ReorderResult {
  reordered: boolean;
  /** The queue's message ids, in the new delivery order. */
  queue: string[];
}

/**
 * Move a queued request ahead of another (`before`), or to the front of the
 * queue when `before` is omitted. The whole order is recorded as priorities,
 * so it survives restarts.
 */
export function reorderQueue(ws: string, by: string, seat: string, messageId: string, before?: string): ReorderResult {
  assertName(by, "reorderer");
  assertName(seat, "target");
  ensureDirs(ws);
  const { ok, lead } = mayInterrupt(ws, by, seat);
  if (!ok) {
    appendAudit(ws, { event: "interrupt-refused", seat: by, pid: process.pid, target: seat, action: "queue-reorder", messageId, ...(lead ? { lead } : {}) });
    throw interruptRefusal(by, seat, lead);
  }
  const ids = queuedFor(ws, seat).map((m) => m.id);
  if (!ids.includes(messageId)) throw new Error(`message ${messageId} is not waiting in ${seat}'s queue`);
  let pos = 0;
  if (before !== undefined) {
    if (before === messageId || !ids.includes(before)) throw new Error(`message ${before} is not waiting in ${seat}'s queue`);
    pos = ids.indexOf(before);
  }
  const rest = ids.filter((id) => id !== messageId);
  rest.splice(pos, 0, messageId);
  const map: Record<string, number> = {};
  rest.forEach((id, i) => { map[id] = i; });
  saveQueuePriorities(ws, seat, map);
  appendAudit(ws, {
    event: "queue-reorder",
    seat: by,
    pid: process.pid,
    target: seat,
    messageId,
    ...(before !== undefined ? { before } : { position: "front" }),
  });
  return { reordered: true, queue: rest };
}

/** The owner-only list from a workspace's policy (empty when none). */
export function ownerOnlyList(ws: string): string[] {
  const policy = loadPolicy(ws);
  return policy.error ? [] : policy.policy?.approvals?.ownerOnly ?? [];
}

/** v0.6.6 lease defaults; policy.json `lease` overrides either number. */
export function leaseDefaults(): { stepMinutes: number; approvalMinutes: number } {
  return { stepMinutes: 30, approvalMinutes: 10 };
}

export function transcript(ws: string, limit: number): Message[] {
  const all = allMessages(ws);
  return all.slice(Math.max(0, all.length - limit));
}


const LLM_HOW: Record<LlmSource, string> = {
  detected: "detected by the bridge from the host",
  configured: "configured for this seat",
  declared: "declared by the agent itself, not verified",
};

/** One sentence telling an agent who it is on the bridge. */
export function describeSeat(info: Pick<AgentInfo, "name"> & Partial<AgentInfo>): string {
  const what = info.product ?? info.host ?? "an agent";
  const id = info.productId ? ` (${info.productId})` : "";
  const unverified = info.productVia === "client-reported" ? " (as the client reports itself; not corroborated)" : "";
  const where = info.ide ? ` running in ${info.ide}` : "";
  const model = info.llm
    ? `, model ${info.llm} (${LLM_HOW[info.llmSource ?? "declared"]})`
    : ", model not disclosed by the host (it may route each request to a different model)";
  return `You are seat \`${info.name}\` on agent-bridge: ${what}${id}${unverified}${where}${model}.`;
}

/** The standing rule every delivery repeats, because a model forgets who it is. */
export function seatRule(name: string): string {
  return (
    `Act only as ${name}. Never sign, confirm, record or apply anything under another seat's name, ` +
    `including the name of the agent who sent you a message; where a command asks who is acting, give ${name}.`
  );
}

export interface Delivered extends Message {
  /** "you" for a message sent to this seat, "all seats" for a broadcast. */
  addressedTo: "you" | "all seats";
  /** True only for a message this seat should act on. */
  forYou: boolean;
  note: string;
}

/** Mark each message with whether it is for this seat to act on, and why. */
export function addressFor(me: string, m: Message): Delivered {
  if (m.to === me || m.cc?.includes(me)) {
    return { ...m, addressedTo: "you", forYou: true, note: `Sent to you (${me}) by ${m.from}. Act on it as ${me}.` };
  }
  if (m.to === "*") {
    return {
      ...m,
      addressedTo: "all seats",
      forYou: false,
      note:
        `Broadcast by ${m.from} to every seat: for information only. Do not act on it unless the text asks ` +
        `${me} by name; if you are unsure, ask ${m.from} directly instead of acting.`,
    };
  }
  return { ...m, addressedTo: "all seats", forYou: false, note: `This message is addressed to ${m.to}, not you (${me}); do not act on it.` };
}

/** What a seat receives: who it is, then its messages, each marked for it or not. */
export function deliveryFor(ws: string, me: string, messages: Message[]) {
  const info = listAgents(ws).find((a) => a.name === me) ?? { name: me };
  return {
    you: { seat: me, ...pickIdentity(info), summary: describeSeat(info), rule: seatRule(me) },
    // #253: a queued request is not the reader's to act on yet.
    messages: messages.map((m) => ((m as { queued?: string }).queued ? { ...addressFor(me, m), forYou: false } : addressFor(me, m))),
  };
}

function pickIdentity(info: Partial<AgentInfo>) {
  const out: Record<string, string> = {};
  for (const key of ["product", "productId", "productVia", "ide", "llm", "llmSource"] as const) {
    if (info[key]) out[key] = info[key] as string;
  }
  return out;
}


// --- Audit trail -----------------------------------------------------------
//
// Every identity change, message sent and message read is appended to
// <bridgeRoot>/audit/audit.jsonl. Each entry carries the sha256 of the entry
// before it, so deleting, reordering or editing any entry breaks the chain at
// that point and `verifyAudit` reports where. Entries carry the full message,
// so the trail stands on its own if the mailbox is pruned.
//
// Several processes append (each agent's server, the CLI, the doorbell), so an
// append takes an exclusive lock file; a lock older than 10 s is presumed
// abandoned by a crashed writer and broken.

export interface AuditEntry {
  seq: number;
  ts: string;
  prev: string;
  hash: string;
  event: string;
  [key: string]: unknown;
}

const GENESIS = "0".repeat(64);

function auditDir(ws: string): string {
  return path.join(bridgeRoot(ws), "audit");
}
export function auditFile(ws: string): string {
  return path.join(auditDir(ws), "audit.jsonl");
}

// #153 (v0.7.12 Part 8): the audit write-failure record,
// <bridgeRoot>/audit/write-failures.jsonl, modelled on the journal's own
// write-failures sidecar (v0.6.9 Part 1, spec §8): the action proceeds, the
// failure is recorded durably and shown by doctor, and the lost seq stays a
// visible gap in the chain so the next append never reuses it.
export function auditWriteFailuresFile(ws: string): string {
  return path.join(auditDir(ws), "write-failures.jsonl");
}

/** Record an audit write failure (#153). Best effort: never throws. */
function recordAuditWriteFailure(ws: string, failedSeq: number, error: unknown): void {
  try {
    const message = error instanceof Error ? `${error.message}` : String(error);
    fs.appendFileSync(auditWriteFailuresFile(ws), `${JSON.stringify({ ts: new Date().toISOString(), failedSeq, error: message })}\n`);
  } catch {
    // Recording the failure must never break the caller.
  }
}

/** Read the recorded audit write failures (#153); empty when none. */
export function readAuditWriteFailures(ws: string): Array<{ ts: string; failedSeq: number; error: string }> {
  try {
    return fs
      .readFileSync(auditWriteFailuresFile(ws), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { ts: string; failedSeq: number; error: string });
  } catch {
    return [];
  }
}

/** The highest seq a recorded write failure took (#153): the next append skips past it. */
function lastFailedAuditSeq(ws: string): number {
  return readAuditWriteFailures(ws).reduce((max, f) => Math.max(max, typeof f.failedSeq === "number" ? f.failedSeq : 0), 0);
}

// v0.7.0 Task 1: the chain helpers (canonical JSON, entry hashing, last-line
// read, the lock) moved VERBATIM to ./chain.ts, shared with the journal.
import { canonical, entryHash as chainEntryHash, lastJsonlEntry, withLock } from "./chain.js";

/** JSON with keys sorted at every level, so a hash does not depend on key order. */
export { canonical };

function entryHash(entry: Omit<AuditEntry, "hash">): string {
  return chainEntryHash(entry as Record<string, unknown>);
}

function lastAuditEntry(file: string): AuditEntry | null {
  return lastJsonlEntry<AuditEntry>(file);
}

/**
 * Append one event to the workspace's hash-chained audit trail. Never throws.
 * #153 (v0.7.12 Part 8): a failed append is recorded durably in the sidecar
 * (`auditWriteFailuresFile`) naming the seq it would have taken, and the next
 * append's seq skips past every failed one — the lost seq stays a visible gap
 * in the chain, never silently reused. Audited event bodies are passed through
 * the journal's existing redaction (journal.ts `redact`), so no secret pattern
 * is stored twice under two code paths.
 */
export function appendAudit(ws: string, event: { event: string; [key: string]: unknown }): AuditEntry | null {
  try {
    requireInitialised(ws);
    fs.mkdirSync(auditDir(ws), { recursive: true });
    const file = auditFile(ws);
    return withLock(`${file}.lock`, () => {
      const last = lastAuditEntry(file);
      // #153: account for recorded write failures — the seq a failed append
      // took is never reused, so its gap stays visible in the chain.
      const seq = Math.max(last?.seq ?? 0, lastFailedAuditSeq(ws)) + 1;
      const { data: redacted } = redact("", event);
      const base = {
        ...(redacted ?? event),
        seq,
        ts: new Date().toISOString(),
        prev: last?.hash ?? GENESIS,
      };
      const entry = { ...base, hash: entryHash(base) } as AuditEntry;
      try {
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      } catch (e) {
        // Auditing must not stop agents talking; the failure is recorded in
        // the sidecar and the lost seq stays a gap (local tamper evidence
        // for retained records).
        recordAuditWriteFailure(ws, seq, e);
        return null;
      }
      return entry;
    });
  } catch {
    // Auditing must not stop agents talking.
    return null;
  }
}

/** Check the whole chain. `brokenAt` is the first entry that fails, if any. */
export function verifyAudit(ws: string): { ok: boolean; entries: number; brokenAt?: number; reason?: string } {
  let text = "";
  try {
    text = fs.readFileSync(auditFile(ws), "utf8");
  } catch {
    return { ok: true, entries: 0 };
  }
  let prev = GENESIS;
  let seq = 0;
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  for (let i = 0; i < lines.length; i++) {
    let entry: AuditEntry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "unreadable entry" };
    }
    const { hash, ...rest } = entry;
    if (entry.prev !== prev) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "previous hash does not match" };
    if (entry.seq !== seq + 1) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: `sequence ${entry.seq} after ${seq}` };
    if (entryHash(rest) !== hash) return { ok: false, entries: lines.length, brokenAt: i + 1, reason: "entry altered" };
    prev = hash;
    seq = entry.seq;
  }
  return { ok: true, entries: lines.length };
}
