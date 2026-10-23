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

export interface Message {
  id: string;
  ts: string;
  from: string;
  to: string; // agent name or "*" for broadcast
  subject?: string;
  body: string;
  replyTo?: string;
}

export interface AgentInfo {
  name: string;
  lastSeen: string;
  pid: number;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_BODY = 200_000;

export function assertName(name: string, field = "agent name"): void {
  if (!NAME_RE.test(name)) throw new Error(`invalid ${field} "${name}": use lowercase letters, digits and dashes (max 32)`);
}

export function bridgeRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".agent-bridge");
}

/**
 * Walk up from `startDir` (default: cwd) to find the nearest directory that
 * contains a `.agent-bridge/` mailbox. Returns the workspace root (the parent
 * of `.agent-bridge/`), or null if none is found.
 */
export function discoverWorkspace(startDir?: string): string | null {
  let dir = path.resolve(startDir ?? process.cwd());
  const root = path.parse(dir).root;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".agent-bridge"))) return dir;
    if (dir === root) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Read the persisted agent name from `<bridgeRoot>/.name`. Returns null if
 * the file does not exist.
 */
export function readAgentName(bridgeRootDir: string): string | null {
  const file = path.join(bridgeRootDir, ".name");
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Persist an agent name into `<bridgeRoot>/.name` so the server can re-use it
 * on restart without needing `--agent`.
 */
export function writeAgentName(bridgeRootDir: string, name: string): void {
  fs.mkdirSync(bridgeRootDir, { recursive: true });
  writeAtomic(path.join(bridgeRootDir, ".name"), name);
}
function messagesDir(ws: string): string {
  return path.join(bridgeRoot(ws), "messages");
}
function agentsDir(ws: string): string {
  return path.join(bridgeRoot(ws), "agents");
}
function ensureDirs(ws: string): void {
  fs.mkdirSync(messagesDir(ws), { recursive: true });
  fs.mkdirSync(agentsDir(ws), { recursive: true });
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function heartbeat(ws: string, agent: string): AgentInfo {
  assertName(agent);
  ensureDirs(ws);
  const info: AgentInfo = { name: agent, lastSeen: new Date().toISOString(), pid: process.pid };
  writeAtomic(path.join(agentsDir(ws), `${agent}.json`), JSON.stringify(info));
  return info;
}

export function listAgents(ws: string): AgentInfo[] {
  ensureDirs(ws);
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
    .filter((a): a is AgentInfo => a !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function sendMessage(
  ws: string,
  from: string,
  to: string,
  body: string,
  opts: { subject?: string; replyTo?: string } = {}
): Message {
  assertName(from, "sender");
  if (to !== "*") assertName(to, "recipient");
  if (to === from) throw new Error("cannot send a message to yourself");
  if (body.length === 0 || body.length > MAX_BODY) throw new Error(`body must be 1..${MAX_BODY} characters`);
  ensureDirs(ws);
  const msg: Message = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    from,
    to,
    body,
    ...(opts.subject ? { subject: opts.subject } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
  };
  // Filename sorts chronologically; id suffix keeps it unique.
  const file = path.join(messagesDir(ws), `${Date.now().toString().padStart(15, "0")}-${msg.id}.json`);
  writeAtomic(file, JSON.stringify(msg));
  heartbeat(ws, from);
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
  const unread = allMessages(ws).filter(
    (m) => (m.to === agent || m.to === "*") && m.from !== agent && !acked.has(m.id) && (!opts.filter || opts.filter(m))
  );
  if (opts.ack && unread.length > 0) {
    for (const m of unread) acked.add(m.id);
    saveAcked(ws, agent, acked);
  }
  heartbeat(ws, agent);
  return unread;
}

/**
 * Resolve as soon as `agent` has unread messages matching `filter` (acknowledging
 * them), or with [] after `timeoutMs`. Wakes on fs.watch events, with a 1 s
 * polling fallback.
 */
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
      const msgs = readInbox(ws, agent, { ack: true, filter });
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
export async function ask(ws: string, from: string, to: string, body: string, timeoutMs: number, subject?: string) {
  if (to === "*") throw new Error("ask needs a single recipient, not a broadcast");
  const sent = sendMessage(ws, from, to, body, { subject });
  const replies = await waitForMessages(ws, from, timeoutMs, (m) => m.replyTo === sent.id && m.from === to);
  return { sent, reply: replies[0] ?? null };
}

export function replyTo(ws: string, from: string, messageId: string, body: string): Message {
  const original = allMessages(ws).find((m) => m.id === messageId);
  if (!original) throw new Error(`no message with id ${messageId}`);
  return sendMessage(ws, from, original.from, body, { replyTo: messageId, subject: original.subject });
}

export function transcript(ws: string, limit: number): Message[] {
  const all = allMessages(ws);
  return all.slice(Math.max(0, all.length - limit));
}
