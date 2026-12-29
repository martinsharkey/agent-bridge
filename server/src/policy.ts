/**
 * mcp-agent-bridge/src/policy.ts
 *
 * Workspace policy (F7a/F20, v0.6.0): what workers may do, and the handle
 * every agent signs with. One file, `<workspace>/.agent-bridge/policy.json`,
 * read by the server, the extension and the CLI — this module is the single
 * loader, copied into the extension as policy.mjs by `npm run setup`.
 * The approved worker-command list (see loadApprovedCommands) ships with the
 * extension as worker-commands.json.
 *
 * JSON, not YAML: the extension ships without node_modules, so the format is
 * parsed by JSON.parse and validated by hand-written checks with clear errors
 * (the consensus allowed "policy.yaml or a section of AGENTS.md"; JSON was
 * chosen because it needs zero dependencies — recorded in README).
 *
 * Schema:
 *   {
 *     "workspace": "<workspace name, declared, never guessed from the folder>",
 *     "owner": "<optional human owner, for the doctor's git-identity check>",
 *     "handles": { "<seat>": "<estate-unique handle>" },
 *     "workers": { "git": "none" | "commit-only" | "full", "shell": "plain-only" | "any" },
 *     "lead": "<seat>",    // push and merge are lead-only
 *     "lease": { "stepMinutes": 30, "approvalMinutes": 10 },  // v0.6.6: stuck-request lease
 *     "hosts": [ { ...host adapter entry... } ]  // part R: registry overrides
 *   }
 *
 * Missing file → today's behaviour exactly (same preamble text, no handles).
 * Invalid file → the bridge keeps today's behaviour, loadPolicy reports the
 * error, and `doctor` reports FAIL.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

export interface Policy {
  /** Workspace name, declared here, never guessed from the folder name. */
  workspace?: string;
  /** The human owner, optional; doctor warns when agents commit as the owner. */
  owner?: string;
  /** Seat → estate-unique handle (F20), e.g. {"claude":"bob-briefcase","zoo":"bob-briefcase/zoo"}. */
  handles?: Record<string, string>;
  /** What workers may do. Push and merge are always lead-only. */
  workers?: {
    git?: "none" | "commit-only" | "full";
    shell?: "plain-only" | "any";
    /**
     * #78: keep workers inside the workspace. "workspace-only" (the only mode
     * today) refuses a worker brief that names an absolute path outside the
     * workspace — the sender is told to raise the outside read with the lead
     * instead of sending the worker there. Absent means unchecked.
     */
    files?: "workspace-only";
    /**
     * #219: external folders the owner has approved for workers, as absolute
     * paths. A brief naming a path inside one passes the "workspace-only" check.
     * Only the owner adds to this list (policy.json).
     */
    allowedRoots?: string[];
    /**
     * #62: the owner's approved command lists for roo-family hosts' auto-approval
     * (allowedCommands / deniedCommands). Applied by the doorbell; deny wins.
     */
    commands?: { allow: string[]; deny: string[] };
  };
  /** The seat that may push and merge. */
  lead?: string;
  /**
   * v0.6.6: the stuck-request lease. A request busy with no new step for
   * `stepMinutes`, or waiting on an approval for `approvalMinutes`, gets the
   * requester one "possibly stuck" message. Defaults 30 and 10.
   */
  lease?: { stepMinutes?: number; approvalMinutes?: number };
  /** #231: how often an idle agent is woken while work waits (default 15; 0 is off). */
  work?: { pollMinutes?: number };
  /**
   * #108: the watchdog. A request in flight with no progress signal for
   * `noProgressMinutes` alerts the lead and the issuer once (repeating at
   * most every noProgressMinutes×3). Default 10.
   */
  watchdog?: { noProgressMinutes?: number; silentMinutes?: number };
  subtasks?: { stallMinutes?: number };
  /**
   * #59: who may interrupt a worker seat (stop its task, control its queue).
   * The key is the seat that may be interrupted; the list holds the seats (and
   * roles) that may interrupt it. The policy `lead` may interrupt every seat;
   * a seat may never list itself — interrupt rights are never self-granted.
   */
  interruptibleBy?: Record<string, string[]>;
  /**
   * v0.6.6: commands the bridge never presses approve on, whoever decides.
   * Each entry is a command prefix (or a flag such as "--no-verify", matched
   * anywhere). Empty by default: the owner delegated approval to the lead
   * (2026-10-30, "I do not want to constrain Claude from working on my behalf").
   */
  approvals?: { ownerOnly?: string[] };
  /**
   * #102: hold this workspace's runtime at a pinned release version. Absent:
   * the workspace installs and updates to the newest release tag on the
   * origin. A pin is the ONLY way a workspace stays behind the newest
   * release — never a copy of the retired shared home install.
   */
  runtime?: { pin?: string };
  /**
   * #142 (owner rulings, 2026-11-01: "Your release process is killing my
   * machines" / "You shouldn't be running tests on other machines. These are
   * live machines writing code and being used for business."): the update
   * controls. `paused` stops the updater BEFORE any fetch (the documented
   * pause switch — set it, and no staging, no fetch, no test runs until it is
   * cleared). `maxStagingAttempts` caps failed stagings of one version
   * (default 3) until a newer tag appears or the owner asks. `diskFloorGB`
   * refuses to stage when free disk is below it (default 10 GB).
   */
  updates?: { paused?: boolean; maxStagingAttempts?: number; diskFloorGB?: number };
  /** Host-adapter entries merged over hosts/registry.json (part R). Validated loosely here; hosts.ts consumes them. */
  hosts?: unknown[];
  /**
   * Host ids `init` configured in this workspace (#32 self-heal, v0.6.1).
   * Repairs restore exactly this set, never every detected host. Distinct
   * from `hosts` (adapter entries).
   */
  initHosts?: string[];
  /**
   * v0.7.15 D (owner requirement, 22 Dec 2026 — the trigger: the bridge
   * refused a lead request to push from the second Mac, because policy
   * names ONE lead and push/merge/tag are lead-only): delegation of lead
   * capabilities, NOT joint leads. The lead or the human grants named
   * capabilities to named seats; each grant has a scope, an optional
   * expiry, and is revocable by policy edit. Defaults: no grants, and a
   * grant expires after one day unless the grantor sets a longer expiry
   * (grants expire unless the grantor sets a longer expiry — the owner's
   * default, open for the owner to change). Merge to main and deploy stay
   * with the lead unless the human assigns a second merger by an explicit,
   * logged grant. A delegated seat can never grant itself or others more
   * than it holds, and never edits this file directly — grants change only
   * by the human or the policy lead editing policy.json.
   */
  grants?: Grant[];
  /**
   * #201: per-seat doorbell setting. The doorbell expects a seat like Bob to
   * sit in listener mode; when the seat works in Agent mode a listener task
   * cannot act on the request — it only folds or interrupts the work. A seat
   * listed here as "off" reads its inbox on its own schedule: the doorbell
   * never rings it (no new task, no listener start, no ack on its behalf).
   * Absent or "on": today's behaviour. Default "on". Today only the Bob
   * listener path reads this setting; "off" on any other seat is accepted but
   * has no effect.
   */
  doorbell?: Record<string, "on" | "off">;
}

/** v0.7.15 D: one delegated capability. */
export interface Grant {
  /** A stable id for the grant (audit rows name it). */
  id: string;
  /** The seat the capability is granted to. */
  seat: string;
  /** The capability: one of the needs (git:push, git:merge, git:tag, shell:any) or a lead action (decide, queue). */
  capability: string;
  /** Scope: branches (git:push to refs/heads/<seat>/* only by default), workspace, or target seat. */
  scope?: { branches?: string; workspace?: string; seat?: string };
  /** Who granted it (the human or the policy lead at the time). */
  grantedBy: string;
  /** ISO date; absent means the default expiry (one day) applies. */
  expiresAt?: string;
}

export interface PolicyResult {
  /** True when a policy.json exists in this workspace. */
  present: boolean;
  /** The validated policy, when present and valid. */
  policy?: Policy;
  /** The validation error, when present and invalid. */
  error?: string;
}

/** Capabilities a sender may declare a request needs (F7a amendment: policy beats brief). */
export type Need = "git:commit" | "git:push" | "git:merge" | "git:tag" | "shell:any";
export const NEEDS: readonly Need[] = ["git:commit", "git:push", "git:merge", "git:tag", "shell:any"];

const GIT_MODES = ["none", "commit-only", "full"] as const;
const SHELL_MODES = ["plain-only", "any"] as const;
const SEAT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TOP_KEYS = ["workspace", "owner", "handles", "workers", "lead", "lease", "work", "watchdog", "subtasks", "approvals", "hosts", "initHosts", "interruptibleBy", "runtime", "updates", "grants", "doorbell"];

export function policyFile(ws: string): string {
  return path.join(ws, ".agent-bridge", "policy.json");
}

/** Validate a parsed policy. Throws with a clear error naming the field. */
export function validatePolicy(raw: unknown): Policy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("policy.json must be a JSON object");
  const p = raw as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!TOP_KEYS.includes(key)) throw new Error(`${key} is not a known policy key (expected one of ${TOP_KEYS.join(", ")})`);
  }
  const out: Policy = {};
  if (p.workspace !== undefined) {
    if (typeof p.workspace !== "string" || p.workspace.trim() === "") throw new Error("workspace must be a non-empty string");
    out.workspace = p.workspace;
  }
  if (p.owner !== undefined) {
    if (typeof p.owner !== "string" || p.owner.trim() === "") throw new Error("owner must be a non-empty string");
    out.owner = p.owner;
  }
  if (p.lead !== undefined) {
    if (typeof p.lead !== "string" || !SEAT_RE.test(p.lead)) throw new Error(`lead must be a seat name (lowercase letters, digits, dashes; max 32): "${p.lead}"`);
    out.lead = p.lead;
  }
  if (p.handles !== undefined) {
    if (typeof p.handles !== "object" || p.handles === null || Array.isArray(p.handles)) throw new Error("handles must be an object of seat -> handle");
    const handles: Record<string, string> = {};
    const seen = new Map<string, string>();
    for (const [seat, handle] of Object.entries(p.handles as Record<string, unknown>)) {
      if (!SEAT_RE.test(seat)) throw new Error(`handles seat "${seat}" is not a valid seat name (lowercase letters, digits, dashes; max 32)`);
      if (typeof handle !== "string" || handle.trim() === "") throw new Error(`handles["${seat}"] must be a non-empty string`);
      const first = seen.get(handle);
      if (first !== undefined) throw new Error(`duplicate handle "${handle}" for seats "${first}" and "${seat}": handles must be unique`);
      seen.set(handle, seat);
      handles[seat] = handle;
    }
    out.handles = handles;
  }
  if (p.workers !== undefined) {
    if (typeof p.workers !== "object" || p.workers === null || Array.isArray(p.workers)) throw new Error("workers must be an object");
    const w = p.workers as Record<string, unknown>;
    for (const key of Object.keys(w)) {
      if (key !== "git" && key !== "shell" && key !== "commands" && key !== "files" && key !== "allowedRoots") throw new Error(`workers.${key} is not a known policy key (expected git, shell, commands, files or allowedRoots)`);
    }
    const workers: NonNullable<Policy["workers"]> = {};
    if (w.git !== undefined) {
      if (typeof w.git !== "string" || !(GIT_MODES as readonly string[]).includes(w.git)) throw new Error(`workers.git must be one of ${GIT_MODES.join(" | ")}`);
      workers.git = w.git as Policy["workers"] extends { git?: infer G } ? G : never;
    }
    if (w.shell !== undefined) {
      if (typeof w.shell !== "string" || !(SHELL_MODES as readonly string[]).includes(w.shell)) throw new Error(`workers.shell must be one of ${SHELL_MODES.join(" | ")}`);
      workers.shell = w.shell as Policy["workers"] extends { shell?: infer S } ? S : never;
    }
    if (w.files !== undefined) {
      if (typeof w.files !== "string" || w.files !== "workspace-only") throw new Error('workers.files must be "workspace-only"');
      workers.files = "workspace-only";
    }
    if (w.allowedRoots !== undefined) {
      const r = w.allowedRoots;
      if (!Array.isArray(r) || r.length > 50 || r.some((x) => typeof x !== "string" || !path.isAbsolute(x) && !/^[A-Za-z]:[\\/]/.test(x))) {
        throw new Error("workers.allowedRoots must be a list of at most 50 absolute folder paths");
      }
      workers.allowedRoots = r as string[];
    }
    if (w.commands !== undefined) {
      const c = w.commands as Record<string, unknown>;
      if (typeof c !== "object" || c === null || Array.isArray(c)) throw new Error("workers.commands must be an object with allow and deny lists");
      for (const key of Object.keys(c)) if (key !== "allow" && key !== "deny") throw new Error(`workers.commands.${key} is not known (expected allow or deny)`);
      const list = (name: "allow" | "deny"): string[] => {
        const v = c[name] ?? [];
        if (!Array.isArray(v) || v.length > 500) throw new Error(`workers.commands.${name} must be a list of at most 500 command prefixes`);
        for (const item of v) {
          if (typeof item !== "string" || !item.trim() || /[\r\n]/.test(item)) throw new Error(`workers.commands.${name} entries must be non-empty single-line strings`);
        }
        return v as string[];
      };
      workers.commands = { allow: list("allow"), deny: list("deny") };
    }
    out.workers = workers;
  }
  if (p.hosts !== undefined) {
    if (!Array.isArray(p.hosts)) throw new Error("hosts must be an array of host adapter entries (see hosts/registry.json)");
    for (const h of p.hosts) {
      if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error("each hosts entry must be an object");
      const e = h as Record<string, unknown>;
      if (typeof e.id !== "string" || e.id.trim() === "") throw new Error("each hosts entry needs a non-empty string id");
      if (typeof e.defaultSeat !== "string" || e.defaultSeat.trim() === "") throw new Error(`hosts entry "${e.id}" needs a defaultSeat`);
      if (typeof e.api !== "string" || !["roo-family", "claude-code-hooks", "mcp-only", "bob-api"].includes(e.api)) throw new Error(`hosts entry "${e.id}" api must be one of roo-family | claude-code-hooks | mcp-only | bob-api`);
      if (!e.match || typeof e.match !== "object" || Array.isArray(e.match)) throw new Error(`hosts entry "${e.id}" needs a match object`);
      if (!e.mcpConfig || typeof e.mcpConfig !== "object" || typeof (e.mcpConfig as any).path !== "string") throw new Error(`hosts entry "${e.id}" needs mcpConfig with a path`);
    }
    out.hosts = p.hosts;
  }
  if (p.lease !== undefined) {
    if (typeof p.lease !== "object" || p.lease === null || Array.isArray(p.lease)) throw new Error("lease must be an object with stepMinutes and/or approvalMinutes");
    const l = p.lease as Record<string, unknown>;
    for (const key of Object.keys(l)) if (key !== "stepMinutes" && key !== "approvalMinutes") throw new Error(`lease.${key} is not a known policy key (expected stepMinutes or approvalMinutes)`);
    const minutes = (name: "stepMinutes" | "approvalMinutes"): number | undefined => {
      if (l[name] === undefined) return undefined;
      const v = l[name];
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new Error(`lease.${name} must be a positive number of minutes`);
      return v;
    };
    const lease: NonNullable<Policy["lease"]> = {};
    const step = minutes("stepMinutes");
    if (step !== undefined) lease.stepMinutes = step;
    const approval = minutes("approvalMinutes");
    if (approval !== undefined) lease.approvalMinutes = approval;
    out.lease = lease;
  }
  if (p.work !== undefined) {
    if (typeof p.work !== "object" || p.work === null || Array.isArray(p.work)) throw new Error("work must be an object with pollMinutes");
    const w = p.work as Record<string, unknown>;
    for (const key of Object.keys(w)) if (key !== "pollMinutes") throw new Error(`work.${key} is not a known policy key (expected pollMinutes)`);
    const every = w.pollMinutes;
    if (every !== undefined && (typeof every !== "number" || !Number.isFinite(every) || every < 0)) throw new Error("work.pollMinutes must be a number of minutes, 0 or more");
    out.work = every === undefined ? {} : { pollMinutes: every };
  }
  if (p.watchdog !== undefined) {
    if (typeof p.watchdog !== "object" || p.watchdog === null || Array.isArray(p.watchdog)) throw new Error("watchdog must be an object with noProgressMinutes");
    const w = p.watchdog as Record<string, unknown>;
    // v0.7.15 A5: silentMinutes — a fresh heartbeat with no host message and
    // no journal note for this long raises the urgent silent-seat alert.
    for (const key of Object.keys(w)) if (key !== "noProgressMinutes" && key !== "silentMinutes") throw new Error(`watchdog.${key} is not a known policy key (expected noProgressMinutes or silentMinutes)`);
    const outW: NonNullable<Policy["watchdog"]> = {};
    if (w.noProgressMinutes !== undefined) {
      const v = w.noProgressMinutes;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new Error("watchdog.noProgressMinutes must be a positive number of minutes");
      outW.noProgressMinutes = v;
    }
    if (w.silentMinutes !== undefined) {
      const v = w.silentMinutes;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new Error("watchdog.silentMinutes must be a positive number of minutes");
      outW.silentMinutes = v;
    }
    out.watchdog = outW;
  }
  if (p.subtasks !== undefined) {
    if (typeof p.subtasks !== "object" || p.subtasks === null || Array.isArray(p.subtasks)) throw new Error("subtasks must be an object with stallMinutes");
    const s = p.subtasks as Record<string, unknown>;
    for (const key of Object.keys(s)) if (key !== "stallMinutes") throw new Error(`subtasks.${key} is not a known policy key (expected stallMinutes)`);
    if (typeof s.stallMinutes !== "number" || !Number.isFinite(s.stallMinutes) || s.stallMinutes <= 0) throw new Error("subtasks.stallMinutes must be a positive number of minutes");
    out.subtasks = { stallMinutes: s.stallMinutes };
  }
  if (p.approvals !== undefined) {
    if (typeof p.approvals !== "object" || p.approvals === null || Array.isArray(p.approvals)) throw new Error("approvals must be an object with ownerOnly");
    const a = p.approvals as Record<string, unknown>;
    for (const key of Object.keys(a)) if (key !== "ownerOnly") throw new Error(`approvals.${key} is not a known policy key (expected ownerOnly)`);
    if (a.ownerOnly !== undefined && (!Array.isArray(a.ownerOnly) || a.ownerOnly.some((c) => typeof c !== "string" || c.trim() === ""))) {
      throw new Error("approvals.ownerOnly must be an array of non-empty command prefixes");
    }
    out.approvals = a.ownerOnly === undefined ? {} : { ownerOnly: a.ownerOnly as string[] };
  }
  if (p.interruptibleBy !== undefined) {
    if (typeof p.interruptibleBy !== "object" || p.interruptibleBy === null || Array.isArray(p.interruptibleBy)) throw new Error("interruptibleBy must be an object of seat -> seats (and roles) that may interrupt it");
    const map: Record<string, string[]> = {};
    for (const [seat, list] of Object.entries(p.interruptibleBy as Record<string, unknown>)) {
      if (!SEAT_RE.test(seat)) throw new Error(`interruptibleBy seat "${seat}" is not a valid seat name (lowercase letters, digits, dashes; max 32)`);
      if (!Array.isArray(list) || list.some((s) => typeof s !== "string" || s.trim() === "")) throw new Error(`interruptibleBy["${seat}"] must be a list of seat names or roles`);
      if (list.includes(seat)) throw new Error(`interruptibleBy["${seat}"] must not include ${seat} itself: interrupt rights are never self-granted`);
      map[seat] = list as string[];
    }
    out.interruptibleBy = map;
  }
  if (p.grants !== undefined) {
    // v0.7.15 D: delegation grants. Validated here so a malformed grant is a
    // policy error (the whole file is then ignored, fail closed), never a
    // silently accepted capability.
    if (!Array.isArray(p.grants)) throw new Error("grants must be a list of {id, seat, capability, grantedBy, scope?, expiresAt?}");
    const grants: Grant[] = [];
    for (const [i, raw] of (p.grants as unknown[]).entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`grants[${i}] must be an object`);
      const g = raw as Record<string, unknown>;
      if (typeof g.id !== "string" || g.id.trim() === "") throw new Error(`grants[${i}].id must be a non-empty string`);
      if (typeof g.seat !== "string" || !SEAT_RE.test(g.seat)) throw new Error(`grants[${i}].seat must be a seat name (lowercase letters, digits, dashes; max 32)`);
      if (typeof g.capability !== "string" || g.capability.trim() === "") throw new Error(`grants[${i}].capability must be a non-empty string`);
      if (typeof g.grantedBy !== "string" || g.grantedBy.trim() === "") throw new Error(`grants[${i}].grantedBy must name who granted it`);
      if (g.scope !== undefined && (typeof g.scope !== "object" || g.scope === null || Array.isArray(g.scope))) throw new Error(`grants[${i}].scope must be an object`);
      for (const key of ["expiresAt", "grantedAt"]) {
        if (g[key] !== undefined && (typeof g[key] !== "string" || !Number.isFinite(Date.parse(g[key] as string)))) throw new Error(`grants[${i}].${key} must be an ISO date`);
      }
      grants.push(g as unknown as Grant);
    }
    out.grants = grants;
  }
  if (p.doorbell !== undefined) {
    // #201: per-seat doorbell setting. "off" means the seat reads its inbox
    // on its own schedule and the doorbell never rings it.
    if (typeof p.doorbell !== "object" || p.doorbell === null || Array.isArray(p.doorbell)) throw new Error("doorbell must be an object of seat -> \"on\" | \"off\"");
    const doorbell: Record<string, "on" | "off"> = {};
    for (const [seat, value] of Object.entries(p.doorbell as Record<string, unknown>)) {
      if (!SEAT_RE.test(seat)) throw new Error(`doorbell seat "${seat}" is not a valid seat name (lowercase letters, digits, dashes; max 32)`);
      if (value !== "on" && value !== "off") throw new Error(`doorbell["${seat}"] must be "on" or "off"`);
      doorbell[seat] = value;
    }
    out.doorbell = doorbell;
  }
  if (p.initHosts !== undefined) {
    if (!Array.isArray(p.initHosts) || p.initHosts.some((id) => typeof id !== "string" || id.trim() === "")) {
      throw new Error("initHosts must be an array of host id strings (written by agent-bridge init)");
    }
    out.initHosts = p.initHosts as string[];
  }
  if (p.runtime !== undefined) {
    if (typeof p.runtime !== "object" || p.runtime === null || Array.isArray(p.runtime)) throw new Error("runtime must be an object");
    const r = p.runtime as Record<string, unknown>;
    const out2: { pin?: string } = {};
    if (r.pin !== undefined) {
      if (typeof r.pin !== "string" || !/^\d+\.\d+\.\d+$/.test(r.pin)) throw new Error(`runtime.pin must be a release version like "0.7.2", got "${String(r.pin)}"`);
      out2.pin = r.pin;
    }
    out.runtime = out2;
  }
  if (p.updates !== undefined) {
    if (typeof p.updates !== "object" || p.updates === null || Array.isArray(p.updates)) throw new Error("updates must be an object with paused and/or maxStagingAttempts and/or diskFloorGB (#142)");
    const u = p.updates as Record<string, unknown>;
    for (const key of Object.keys(u)) if (key !== "paused" && key !== "maxStagingAttempts" && key !== "diskFloorGB") throw new Error(`updates.${key} is not a known policy key (expected paused, maxStagingAttempts or diskFloorGB)`);
    const outU: NonNullable<Policy["updates"]> = {};
    if (u.paused !== undefined) {
      if (typeof u.paused !== "boolean") throw new Error("updates.paused must be true or false (#142: the documented pause switch, checked before any fetch)");
      outU.paused = u.paused;
    }
    if (u.maxStagingAttempts !== undefined) {
      if (typeof u.maxStagingAttempts !== "number" || !Number.isFinite(u.maxStagingAttempts) || u.maxStagingAttempts < 1) throw new Error("updates.maxStagingAttempts must be a positive whole number of stagings (#142: stop retrying a version after N failed stagings)");
      outU.maxStagingAttempts = Math.floor(u.maxStagingAttempts);
    }
    if (u.diskFloorGB !== undefined) {
      if (typeof u.diskFloorGB !== "number" || !Number.isFinite(u.diskFloorGB) || u.diskFloorGB < 0) throw new Error("updates.diskFloorGB must be a non-negative number of gigabytes (#142: refuse to stage below the free-disk floor)");
      outU.diskFloorGB = u.diskFloorGB;
    }
    out.updates = outU;
  }
  return out;
}

/** The host ids init recorded for this workspace (#32): repairs restore exactly this set. Undefined when never initialised. */
export function recordedHosts(ws: string): string[] | undefined {
  // #57 put the recorded hosts in .agent-bridge/init.json (written by init, or
  // as a legacy marker on first use); policy.json `initHosts` is the earlier
  // v0.6.5 work-in-progress location, still read so nothing recorded is lost.
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "init.json"), "utf8"));
    if (Array.isArray(marker?.hosts) && marker.hosts.every((h: unknown) => typeof h === "string")) return marker.hosts;
  } catch { /* no marker */ }
  const pr = loadPolicy(ws);
  if (pr.error || !pr.policy?.initHosts) return undefined;
  return pr.policy.initHosts;
}

/** Read this workspace's policy. A missing file is not an error: `present: false`. */
export function loadPolicy(ws: string): PolicyResult {
  let text: string;
  try {
    text = fs.readFileSync(policyFile(ws), "utf8");
  } catch {
    return { present: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { present: true, error: `policy.json must be a JSON object (could not parse: ${e instanceof Error ? e.message : String(e)})` };
  }
  try {
    return { present: true, policy: validatePolicy(parsed) };
  } catch (e) {
    return { present: true, error: e instanceof Error ? e.message : String(e) };
  }
}

/** The handle a seat signs with, when policy gives it one. */
export function handleFor(policy: Policy | undefined, seat: string): string | undefined {
  return policy?.handles?.[seat];
}

/** A handle turned into a slug for the noreply commit email. */
export function handleSlug(handle: string): string {
  return handle.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The instruction a seat gets when its workspace has no policy file. It states
 * the owner's standing rules, not a blanket git ban: the owner, 26 Oct 2026,
 * "This needs to be changed centrally and updated ... These restrictions are
 * not ones I added." A workspace narrows or widens this with policy.json.
 * #95 (owner, 2026-10-31: agents "don't know what they are supposed to do"):
 * it also points at the generated .agent-bridge/GUIDE.md — the workspace's
 * tools (the board), the rules and the ADLC process.
 */
export const DEFAULT_INSTRUCTIONS = "Plain commands only where your host asks for approval on compound commands. Work on your own branch or worktree, never main: you may commit as yourself; push, merge, tag and history rewrites are for the lead. Read .agent-bridge/GUIDE.md first: this workspace's tools (the backlog board), the rules and the ADLC process.";

/**
 * The worker instruction the doorbell prepends to every request (F7a). With no
 * policy it is exactly today's hard-coded text. With a policy it states what
 * this seat may do: shell rules, git rules, and its handle.
 */
export function workerInstructions(policy: Policy | undefined, seat: string): string {
  if (!policy) return DEFAULT_INSTRUCTIONS;
  const workers = policy.workers ?? {};
  const handle = handleFor(policy, seat);
  const name = handle ?? seat;
  const parts: string[] = [];
  if (workers.shell === "plain-only") parts.push("Plain commands only: no pipes, no &&, no 2>&1.");
  if (seat === policy.lead) {
    parts.push("You may use git; as the lead you may push and merge.");
  } else if (workers.git === "none") {
    parts.push("Do not run git.");
  } else if (workers.git === "commit-only") {
    parts.push(`You may commit (git add/commit) as ${name}; never push, merge, tag or rewrite history.`);
  } else if (workers.git === "full") {
    parts.push(policy.lead ? `You may use git, but push and merge are for the lead (${policy.lead}) only.` : "You may use git.");
  }
  if (handle) {
    parts.push(
      `Your handle is ${handle}; sign commits and posts with it. ` +
        `Commit identity: git -c user.name=${handle} -c user.email=${handleSlug(handle)}@users.noreply.github.com commit ...`
    );
  }
  if (workers.files === "workspace-only") {
    parts.push(
      "Stay inside the workspace: read or run nothing outside it. If a task needs something outside the workspace, " +
        `raise it as a bridge question to the lead${policy.lead ? ` (${policy.lead})` : ""}, not as an approval prompt to the owner.`,
    );
  }
  return parts.join(" ");
}

/**
 * Policy beats brief (F7a amendment): if the recipient's policy forbids any
 * declared need, the bridge does not deliver. Returns the first refused need
 * with the policy rule that refused it, or null when everything is allowed.
 * With no policy file there is no gating — today's behaviour.
 */
export function refusedNeed(policy: Policy | undefined, seat: string, needs: string[]): { need: Need; rule: string } | null {
  if (!policy || !needs || needs.length === 0) return null;
  const lead = policy.lead;
  const git = policy.workers?.git;
  const shell = policy.workers?.shell;
  for (const need of needs) {
    // v0.7.15 D: an unexpired grant for this seat and capability lifts the
    // refusal. The default expiry is one day when the grant names none.
    const grant = activeGrant(policy, seat, need);
    if (need === "shell:any") {
      if (shell === "plain-only" && !grant) return { need, rule: 'workers.shell is "plain-only"' };
    } else if (need === "git:commit") {
      if (seat !== lead && git === "none" && !grant) return { need, rule: `workers.git is "none" for seat "${seat}"` };
    } else if (need === "git:push" || need === "git:merge") {
      if (seat !== lead && !grant) {
        return { need, rule: `push and merge are lead-only (lead is ${lead ?? "unset"})${grantHint(policy, seat, need)}` };
      }
    } else if (need === "git:tag") {
      if (seat !== lead && git !== "full" && !grant) {
        return {
          need,
          rule:
            git === "commit-only"
              ? `workers.git is "commit-only" for seat "${seat}": tag is not allowed${grantHint(policy, seat, need)}`
              : `workers.git is "${git ?? "unset"}" for seat "${seat}": tag is not allowed${grantHint(policy, seat, need)}`,
        };
      }
    }
  }
  return null;
}

/**
 * v0.7.15 D: the seat's unexpired grant for a capability, or null. A grant
 * with no expiresAt expires after one day (the owner's default: grants
 * expire unless the grantor sets a longer expiry). Scope is checked by the
 * caller where the action carries one (e.g. a push's branch must sit under
 * the grant's branch prefix).
 */
export function activeGrant(policy: Policy | undefined, seat: string, capability: string, now: Date = new Date()): Grant | null {
  if (!policy || !Array.isArray(policy.grants)) return null;
  for (const g of policy.grants) {
    if (!g || g.seat !== seat || g.capability !== capability) continue;
    // Default expiry: one day from the grant's own moment. The policy
    // writer records the grant's creation in expiresAt's absence as
    // grantedAt (a Grant extension this build accepts); a grant with
    // neither is treated as expired — fail closed, never open.
    const fallback = (g as unknown as Record<string, unknown>).grantedAt;
    const expiresAt = g.expiresAt
      ? Date.parse(g.expiresAt)
      : typeof fallback === "string"
        ? Date.parse(fallback) + 24 * 60 * 60 * 1000
        : NaN;
    const exp = Number.isFinite(expiresAt) ? expiresAt : null;
    if (exp !== null && now.getTime() > exp) continue; // expired
    return g;
  }
  return null;
}

/** v0.7.15 D: a refusal names the grant that would allow the action. */
function grantHint(policy: Policy | undefined, seat: string, need: string): string {
  if (!policy || !Array.isArray(policy.grants) || policy.grants.length === 0) return "";
  const example = policy.grants.find((g) => g && g.capability === need);
  if (!example) return "";
  return ` (a policy grant {seat:"${seat}",capability:"${need}"} would allow this; grants are set by the human or the policy lead in policy.json)`;
}


/**
 * #78: workers.files = "workspace-only". Returns the first absolute path the
 * brief names that lies outside the workspace, or null when the brief stays
 * inside. Applied at send/ask to worker seats (not the lead), the same point
 * refusedNeed gates capabilities.
 *
 * What is detected: absolute paths (POSIX /... and Windows drive-letter
 * X:\... or X:/...) and a home-dir "~" prefix. Relative paths are left
 * alone — a brief may legitimately name "src/foo.ts"; only a path that
 * already escapes the workspace by itself is refused. Windows separators
 * are accepted in the same token (/ and \).
 *
 * v0.7.11: the body is pre-processed into a checked copy before the path
 * regex runs (the regex itself is unchanged). Skips, all fail closed:
 *  (a) a URL `scheme://...` — but never `file:`, which names a local path
 *      and must still be refused. The URL ends where a path token ends
 *      (whitespace or one of the regex's own delimiters: backtick, double
 *      quote, single quote, parentheses, comma, semicolon), never at \S+.
 *  (b) a standalone /digits token (a flag or version like 1/2), blanked —
 *      but a /digits token inside a longer path is never skipped.
 * Backtick runs (code spans and ``` fences) are blanked with spaces of the
 * SAME LENGTH, never deleted: deleting could join a word onto a path
 * (`a`x`/etc/passwd`) and hide it, while spaces keep the regex's lookbehind
 * seeing a token start. An unclosed backtick or fence means nothing is
 * skipped at all — fail closed.
 */
export function outsideWorkspacePath(ws: string, body: string, allowedRoots: string[] = []): string | null {
  const wsNorm = path.resolve(ws);
  const roots = allowedRoots.map((r) => path.resolve(r));
  const checked = preprocessForOutsideCheck(body);
  // The path must START a token: a "/" that follows a word character is a
  // relative path's separator ("corpora/inbox/a.md"), not an absolute path.
  const re = /(?<![\w.$~-])(?:~\/[^\s`"'(),;:]*|(?:[A-Za-z]:[\/\\][^\s`"'(),;:]*)|(?:[\/\\][^\s`"'(),;:]*))/g;
  for (const m of checked.matchAll(re)) {
    const raw = m[0];
    let abs: string;
    if (raw.startsWith("~/")) abs = path.join(os.homedir(), raw.slice(2));
    else abs = raw;
    if (/^[A-Za-z]:[\/\\]/.test(abs)) {
      // Drive-letter path: compare case-insensitively on the drive and
      // separator-insensitively (path.resolve normalises separators on POSIX
      // only, so do it by hand here).
      const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
      const target = norm(path.resolve(abs));
      const insideDrive = (root: string) => target === root || target.startsWith(root + "/");
      // #219: an owner-approved folder is allowed here too, compared the same way.
      if (!insideDrive(norm(wsNorm)) && !allowedRoots.some((r) => insideDrive(norm(path.resolve(r))))) return raw;
    } else {
      const resolved = path.resolve(abs);
      const inside = (root: string) => resolved === root || resolved.startsWith(root + path.sep);
      if (!inside(wsNorm) && !roots.some(inside)) return raw;
    }
  }
  return null;
}

/**
 * v0.7.11: blank a run of backticks with spaces, plus everything between
 * the run and its closing run of the same length. Returns null when the
 * run never closes (fail closed — the caller then skips nothing).
 */
function blankTickRun(chars: string[], start: number, tick: string): number | null {
  let i = start;
  while (i < chars.length && chars[i] === tick) i++;
  const runLen = i - start;
  let j = i;
  let closed = false;
  while (j < chars.length) {
    if (chars[j] === "`") {
      let k = j;
      while (k < chars.length && chars[k] === "`") k++;
      if (k - j === runLen) {
        closed = true;
        j = k;
        break;
      }
      j = k;
    } else {
      j++;
    }
  }
  if (!closed) return null;
  for (let p = start; p < j; p++) chars[p] = " ";
  return j;
}

/**
 * v0.7.11: pre-process a brief into a checked copy for the path regex.
 * URLs other than file:, and standalone /digits tokens, are blanked with
 * spaces; code spans and fences are blanked with same-length spaces. When
 * any backtick run is unclosed, the ORIGINAL text is returned unchanged —
 * nothing is skipped, so nothing can hide behind an unclosed marker.
 */
function preprocessForOutsideCheck(body: string): string {
  // ONE index space, UTF-16 units only: chars, body and the URL regex
  // lastIndex must all agree. ([...body] would count code points, so an
  // emoji (a surrogate pair) shifts body's indices against chars' and the
  // loops below can stop advancing — the v0.7.11 #188 hang.)
  const chars = body.split("");
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === "`") {
      const next = blankTickRun(chars, i, "`");
      if (next === null) return body; // unclosed: fail closed
      i = next;
      continue;
    }
    // (a) a URL, but never file: — a file URL names a local path (and the
    // scheme comparison is case-insensitive, as URI schemes are). A URL is
    // a scheme of two or more letters followed by "//": a single letter
    // before ":" is a Windows drive ("D:\hub\code"), never a scheme.
    const urlMatch = /[A-Za-z][A-Za-z0-9+.-]+:\/\//y;
    urlMatch.lastIndex = i;
    const um = urlMatch.exec(body);
    const isFileUrl = /^file:\/\//iy.test(body.slice(i, i + 8));
    if (um && !isFileUrl && (i === 0 || /[\s`"'(,;]/.test(body[i - 1]))) {
      // The URL ends where a path token ends: whitespace or one of the
      // regex's own delimiters — never at \S+.
      let j = i;
      while (j < chars.length && !/[\s`"'(),;]/.test(chars[j])) j++;
      for (let p = i; p < j; p++) chars[p] = " ";
      // every step must advance: a branch that would not move i forward
      // would loop forever, so nudge by one instead.
      i = j > i ? j : i + 1;
      continue;
    }
    // (b) a standalone /digits token: / followed by digits only, then a
    // token end. Inside a longer path (/etc/12) it is NOT skipped.
    if (chars[i] === "/" && (i === 0 || /[\s`"'(),;]/.test(body[i - 1]))) {
      let j = i + 1;
      while (j < chars.length && /[0-9]/.test(chars[j])) j++;
      if (j > i + 1 && (j === chars.length || /[\s`"'(),;]/.test(chars[j]))) {
        for (let p = i; p < j; p++) chars[p] = " ";
        i = j > i ? j : i + 1;
        continue;
      }
    }
    i++;
  }
  return chars.join("");
}

/**
 * #62: a stable hash of the owner's approved command lists, so the doorbell
 * re-applies them only when they change. Undefined when the policy has none.
 */
export function commandsHash(policy: Policy | undefined): string | undefined {
  const c = policy?.workers?.commands;
  if (!c) return undefined;
  return createHash("sha256").update(JSON.stringify({ allow: c.allow, deny: c.deny })).digest("hex");
}

// --- #62 (v070 brief): the owner-approved worker-command list ---------------

/** The rulebook revision this build implements: rules/worker-commands.md revision 8, approved by the owner 2026-11-01 (revision 7: 2026-10-31). */
export const RULEBOOK_SHA256 = "56ec04b33db8f18480af42a17d74644e5478a55bfdd1a335dab845ba923145cd";

/** The bare-command §2 entries that forbid only the command with no arguments (rulebook §8). */
const BARE_DENY = new Set(["git", "python", "powershell", "node"]);

export interface ApprovedCommands {
  allow: string[];
  deny: string[];
}

/** The approved rulebook text (rules/worker-commands.md beside this module, or the copy shipped with the extension). */
export function rulebookText(installRoot: string): string | undefined {
  try {
    return fs.readFileSync(path.join(installRoot, "rules", "worker-commands.md"), "utf8");
  } catch {
    return undefined; // the shipped extension carries only the JSON
  }
}

/**
 * The owner's approved shared lists (#62), from `rules/worker-commands.json`
 * beside this module in the bridge install. Throws when the file is missing or
 * its recorded rulebook sha is not the approved one — the bridge never widens
 * silently, so an unreadable list is never a guess.
 */
export function loadApprovedCommands(installRoot: string): ApprovedCommands {
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(installRoot, "rules", "worker-commands.json"), "utf8"));
  } catch (e) {
    throw new Error(`approved worker commands unreadable in ${installRoot}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed.rulebookSha256 !== RULEBOOK_SHA256) {
    throw new Error("approved worker commands were built against a different rulebook revision; refusing to apply them");
  }
  const list = (v: unknown): string[] => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) throw new Error("approved worker commands must hold non-empty string lists");
    return v as string[];
  };
  return { allow: list(parsed.allow), deny: list(parsed.deny) };
}

/**
 * The effective list for a workspace (rulebook §8): the shared approved list
 * plus the workspace's own `workers.commands {allow, deny}` additions. Deny
 * entries are added together; allow entries are appended. The result never
 * contains a command that is in neither list (the bridge never widens
 * silently).
 */
export function effectiveCommands(shared: ApprovedCommands, workspace: { allow?: string[]; deny?: string[] } | undefined): ApprovedCommands {
  const wsDeny = (workspace?.deny ?? []).filter((d) => !shared.deny.includes(d));
  const wsAllow = (workspace?.allow ?? []).filter((a) => !shared.allow.includes(a));
  return {
    allow: [...shared.allow, ...wsAllow],
    deny: [...shared.deny, ...wsDeny],
  };
}

/**
 * Rulebook §8: a workspace allow entry no §2 deny entry may sit under.
 * Compared word by word (doctor's own view) AND by characters (Zoo's real
 * matcher, a case-insensitive startsWith — matcher record
 * corpora/vendor/zoo-code/observed/command-matcher-3.93.md), except the bare
 * `git`, `python`, `powershell` and `node` entries, which forbid only the
 * command with no arguments. Returns the refusing deny entry, or null.
 */
export function refusedAllowEntry(shared: ApprovedCommands, allowEntry: string): string | null {
  const entry = allowEntry.trim().toLowerCase();
  if (!entry) return null;
  const words = entry.split(/\s+/);
  for (const deny of shared.deny) {
    const d = deny.trim().toLowerCase();
    if (!d) continue;
    if (BARE_DENY.has(d)) {
      // Bare: only the exact command with no arguments is refused.
      if (entry === d) return deny;
      continue;
    }
    // Word-by-word: "git push origin x" begins with the deny "git push".
    const dw = d.split(/\s+/);
    if (dw.length <= words.length && dw.every((w, i) => w === words[i])) return deny;
    // Character prefix: Zoo matches startsWith, so allow "rmx" would sit
    // under the deny "rm" in the worker's real matcher.
    if (entry.startsWith(d)) return deny;
  }
  return null;
}
