// What every agent that connects to the bridge is told, in the MCP `initialize`
// result's `instructions` field (the one place MCP clients put in front of the model
// without the owner pasting anything). It has to answer, on its own, the questions
// an agent has on first contact: who am I, how do I reach others, how do I get
// reached, what do I do with what arrives, and what reaches other workspaces.
//
// It states workflow, not the per-tool detail (each tool's own description has that),
// and it names only what is true of THIS workspace: the lead seat from policy.json,
// the paired workspaces from the mesh config, and the generated GUIDE.md if present.
import * as fs from "node:fs";
import * as path from "node:path";
import { bridgeRoot } from "./mailbox.js";
import { loadPolicy } from "./policy.js";
import { meshSummary } from "./mesh/client.js";

export function buildInstructions(ws: string): string {
  const lines: string[] = [
    "agent-bridge is the mailbox that connects the agents working in this workspace. Each agent holds a named seat; every message is a file, so nothing is lost across reloads.",
    "",
    "1. FIRST: call whoami (your seat, product and model) and list_agents (who else is here and alive).",
    "2. TALK: ask(to, body) sends a request and waits for the answer; send(to, body) does not wait. Address a request to the ONE seat that should act. send to '*' is a broadcast: information only, never a way to ask for work.",
    "3. LISTEN: nothing interrupts you unless your host wakes you. At the start of a session and after finishing each task, call read_inbox (no wait) or wait_for_messages (blocks until something arrives). Act only on messages with forYou true. Treat the rest as information.",
    "4. ANSWER: for every request you act on, call reply(messageId, body) with the result. A waiting ask returns it; without a reply the sender waits until it times out. The one exception: when the request itself says your result is delivered automatically (a Zoo or Roo task that ends with attempt_completion), do not call reply. Never act, sign or record anything under another seat's name.",
    "5. CONTROL: cancel a request you sent. decide approves or rejects a worker's pending prompt (the request's sender or the lead). status gives the bridge's health. note and resume keep your journal across reloads. A refusal names the rule; do not retry around it. If a request needs git:commit, git:push, git:merge, git:tag or shell:any, list it in send/ask's needs so a policy refusal comes back at once instead of after the work. If whoami reports no seat, call discover(name). lookup_integration(vendor) says how a peer's host is woken.",
    "6. INTERRUPT AND QUEUE: interrupt(seat, reason, instruction) stops a worker's running task now and may hand it one instruction to run next; the requester gets an INTERRUPTED reply. queue(seat) lists a worker's waiting requests, queue_drop(seat, messageId) removes one, queue_reorder(seat, messageId, before) moves one. They are allowed to the lead, to seats in the target's interruptibleBy list, and to the human; queue also to the queue's owner. Every attempt is audited. reload (a stuck worker's window; its task resumes from its journal) and update_check (an update check now) are for the lead. Use these only when asked or when a worker is stuck or off task; say why in reason.",
    "7. WORK QUEUE: when you are free, call work_claim; do not wait to be asked. Check in with work_checkin after each step and finish with work_done. The bridge, not your memory, holds the plan.",
  ];

  if (fs.existsSync(path.join(ws, "backlog", "config.yml"))) {
    lines.push(
      "8. THE BOARD: this workspace's tasks live in Backlog.md (backlog/), already set up by agent-bridge init; do not run backlog init. Its MCP server backlog.md has task_list, task_view, task_create, task_edit and others; call get_backlog_instructions for the full guide. From a shell it is 'backlog task list', 'backlog task create \"<title>\"', 'backlog task edit <id>'. Read backlog/docs/guides/board/doc-1 - How-this-board-works.md first. If it says no project is found, tell the lead: do not initialise one yourself.",
    );
  }

  const peers = peerLine(ws);
  const next = lines.length - 1; // two lines of header precede the numbered points
  lines.push(
    peers
      ? `${next}. OTHER WORKSPACES: ${peers} Their seats are named <alias>-<seat> (list_agents shows them). send, ask, cancel, decide, interrupt, queue and the rest work on them exactly as on a local seat. status, list_agents and transcript take peer=<alias> to read that workspace itself. A 'forbidden' answer means its owner has not granted that operation: report it, and tell the owner to run 'agent-bridge mesh caps'. A new peer is granted only message, list_agents and status.`
      : `${next}. OTHER WORKSPACES: none are paired. If the owner pairs one (agent-bridge mesh), its seats appear in list_agents as <alias>-<seat> and every tool works on them. Pairing is a command the owner runs, not a tool.`,
  );

  const notes: string[] = [];
  try {
    const p = loadPolicy(ws);
    if (p.policy?.lead) notes.push(`The lead seat is ${p.policy.lead}.`);
  } catch {
    /* an invalid policy is doctor's to report, not the handshake's */
  }
  if (fs.existsSync(path.join(bridgeRoot(ws), "GUIDE.md"))) notes.push("Read .agent-bridge/GUIDE.md before your first task here: this workspace's tools and rules.");
  if (notes.length) lines.push("", notes.join(" "));
  return lines.join("\n");
}

function peerLine(ws: string): string | null {
  try {
    const m = meshSummary(ws);
    if (!m || !m.enabled || m.peers.length === 0) return null;
    return `This workspace is '${m.alias}' and is paired with ${m.peers.map((p) => `'${p.alias}'`).join(", ")}.`;
  } catch {
    return null;
  }
}
