#!/usr/bin/env node
/**
 * mcp-agent-bridge/src/index.ts
 *
 * MCP stdio server exposing the workspace agent mailbox.
 *
 * Identity is discovered, not declared. The MCP initialize handshake carries
 * `clientInfo`, so the server learns which extension launched it and takes the
 * seat that extension owns — Claude Code becomes `claude`, Zoo Code becomes
 * `zoo`. A seat is named after its extension, never after the model behind it:
 * Zoo pointed at Anthropic is still `zoo`, behaving differently from `claude`.
 *
 * Resolution order, highest first:
 *   1. --agent <name>            explicit override, for a second seat per host
 *   2. $AGENT_BRIDGE_NAME        same, from the environment
 *   3. clientInfo.name           mapped through hosts.json / DEFAULT_HOSTS
 *   4. names.json[host]          the seat this host used last time
 * An unrecognised extension keeps its own slugified name rather than
 * inheriting another agent's seat, and is recorded in hosts-seen.json so the
 * mapping can be completed from fact.
 *
 * Who the seat *is* goes further than its name, because a model often cannot
 * say which product it runs in or which model it is: the bridge records the
 * product, the application around it (from the process tree) and the model
 * (read from the host where it can be, else configured with --llm /
 * $AGENT_BRIDGE_LLM, else whatever the agent declares). Every delivery repeats
 * that identity and marks each message as sent to this seat or broadcast, so
 * an agent never mistakes a broadcast, or another seat's request, for its own.
 *
 * Workspace: --workspace, else $CLAUDE_PROJECT_DIR (set by Claude Code for MCP
 * servers), else the nearest ancestor holding .agent-bridge/.
 * The identity is fixed per process; callers cannot send as another agent.
 *
 * Grounding: McpServer + StdioServerTransport + registerTool and the
 * `isError: true` failure contract — MCP TypeScript SDK docs/server.md
 * ("Tools", "registerTool", error example); zod input schemas — zod v3 README.
 * Client identity after initialize — SDK `Server.getClientVersion()` and the
 * `oninitialized` callback (server/index.d.ts).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as path from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { loadPolicy } from "./policy.js";
import {
  assertName,
  handleFor,
  heartbeat,
  listAgents,
  sendMessage,
  readAsAgent,
  waitForMessages,
  ask,
  replyTo,
  transcript,
  allMessages,
  cancelRequest,
  decideApproval,
  decideSeatApproval,
  approvalHash,
  interruptSeat,
  reloadSeat,
  requestUpdateCheck,
  bridgeStatus,
  listQueue,
  dropQueued,
  reorderQueue,
  queuedFor,
  appendAudit,
  discoverWorkspace,
  readAgentName,
  writeAgentName,
  bridgeRoot,
  resolveHostIdentity,
  recordUnknownHost,
  retireSeat,
  deliveryFor,
  addressFor,
  type HostIdentity,
  type SeatMeta,
} from "./mailbox.js";
import { addWork, claimWork, checkInWork, completeWork, listWork, wakeIdle } from "./work.js";
import * as os from "node:os";
// v0.7.0 stage 1 (issue #31): the journal and its note tool, and resume.
import { toolNote, readJournal } from "./journal.js";
import { buildResume, readForResume, BRIDGE_SEAT } from "./resume.js";
import * as fs from "node:fs";
import { detectAncestry, readExtension, attributeClient, claudeCodeModel, codexModel, type ExtensionInfo } from "./host.js";
import { lookupIntegration } from "./lookup-integration.js";
import { buildInstructions } from "./instructions.js";
import { describeMeshError, meshCall, meshRoute, meshSummary, requirePeer } from "./mesh/client.js";

export * from "./mailbox.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// Resolve workspace: explicit arg > CLAUDE_PROJECT_DIR > walk up from cwd looking for .agent-bridge/
const rawWorkspace = arg("workspace") ?? process.env.CLAUDE_PROJECT_DIR;
const workspace = rawWorkspace
  ? path.resolve(rawWorkspace)
  : (discoverWorkspace() ?? path.resolve(process.cwd()));

// An explicit override wins over anything the handshake reports. Everything
// else waits for initialize, where the client finally tells us who it is.
const override = arg("agent") ?? process.env.AGENT_BRIDGE_NAME ?? "";

// #145: how this process came by its seat, if it has one. "override" is the
// explicit --agent/$AGENT_BRIDGE_NAME name; "handshake" is a name taken in
// oninitialized (names.json for this host, or the clientInfo mapping);
// "none" is no seat yet — discover remains the fallback. An MCP connection is
// never the human seat by any path; the human seat is the owner's CLI, which
// runs in-process against the mailbox directly.
type SeatBinding = "override" | "handshake" | "none";
const HUMAN_ERROR =
  `the human seat is reserved for the owner's CLI; an MCP connection cannot be human by any path. ` +
  `Use your own seat name (via discover or --agent)`;
let humanOverrideRefused = false;
if (override === "human") {
  // Refused outright: no seat, nothing written — and the handshake below does
  // not silently bind a derived seat instead. The process still starts, so
  // every tool call explains the refusal rather than the client seeing a dead
  // server it cannot read an error from.
  humanOverrideRefused = true;
  process.stderr.write(`agent-bridge: ${HUMAN_ERROR}\n`);
} else if (override !== "") {
  assertName(override);
}

let seat = override !== "human" ? override : "";
let seatBinding: SeatBinding = seat === "" ? "none" : "override";
let hostId: HostIdentity | null = null;
// AGENT_BRIDGE_HOST_PROBE=0 turns off the process-tree probe, for tests that
// must not inherit the identity of whatever launched them.
const ancestry = process.env.AGENT_BRIDGE_HOST_PROBE === "0" ? { chain: [] } : detectAncestry();
const configuredLlm = arg("llm") ?? process.env.AGENT_BRIDGE_LLM ?? "";
// The extension behind this process: from an ancestor's folder if there is
// one, else attributed from the client name once the handshake supplies it.
let extension: ExtensionInfo | undefined = ancestry.extensionDir ? readExtension(ancestry.extensionDir, "ancestry") : undefined;
let candidates: string[] | undefined;

/** Stronger ways of knowing the product outrank weaker ones; a doorbell's API read beats inference. */
const VIA_RANK = { "client-reported": 0, "client-name": 1, ancestry: 2, "host-api": 3 } as const;

/** Everything the bridge knows about this seat, read fresh where it can change. */
function seatMeta(): SeatMeta {
  const meta: SeatMeta = {};
  // #93/#103: the server script this process runs from, resolved, so doctor
  // can FAIL a live seat that runs from outside the workspace. argv[1] is the
  // script itself for both the core (index.js) and the front (front.js).
  if (process.argv[1]) meta.serverScript = path.resolve(process.argv[1]);
  if (hostId) {
    meta.host = hostId.host;
    if (hostId.version) meta.hostVersion = hostId.version;
    const via = extension?.via ?? "client-reported";
    const recorded = seat ? listAgents(workspace).find((a) => a.name === seat) : undefined;
    if (!recorded?.productVia || VIA_RANK[recorded.productVia] <= VIA_RANK[via]) {
      meta.product = extension?.displayName ?? extension?.id ?? hostId.client;
      if (extension) meta.productId = extension.version ? `${extension.id} ${extension.version}` : extension.id;
      meta.productVia = via;
    }
  }
  if (ancestry.ide) {
    meta.ide = ancestry.ide.name;
    if (ancestry.ide.version) meta.ideVersion = ancestry.ide.version;
  }
  meta.evidence = {
    ...(hostId ? { client: hostId.client, ...(hostId.version ? { clientVersion: hostId.version } : {}) } : {}),
    osUser: os.userInfo().username,
    hostname: os.hostname(),
    chain: ancestry.chain.map((l) => l.exe),
    ...(extension ? { extensionPath: extension.path, ...(extension.manifestSha256 ? { manifestSha256: extension.manifestSha256 } : {}) } : {}),
    ...(candidates ? { candidates } : {}),
  };
  // Read the model from the record the agent's own host keeps, chosen by
  // evidence: a Claude Code session id, or a Codex agent binary above us.
  const detected = process.env.CLAUDE_CODE_SESSION_ID ? claudeCodeModel() : ancestry.codex ? codexModel() : undefined;
  if (detected) {
    meta.llm = detected;
    meta.llmSource = "detected";
  } else if (configuredLlm) {
    meta.llm = configuredLlm;
    meta.llmSource = "configured";
  }
  return meta;
}

/** The seat this process holds, or an error telling the caller how to get one. */
function requireSeat(): string {
  if (seat === "") {
    if (override === "human") {
      // #145: a human override on an MCP connection is refused, not ignored.
      throw new Error(HUMAN_ERROR);
    }
    throw new Error(
      "No identity set: this client sent no usable clientInfo and no --agent was given. Call 'discover' with your agent name."
    );
  }
  heartbeat(workspace, seat, seatMeta());
  return seat;
}

const MAX_WAIT_S = 3600;
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true as const,
});
// v0.7.0 Task 2 (#31): the server's version comes from its own package.json,
// never a literal that drifts.
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();
/** The version this server reports (from server/package.json). */
export function serverVersion(): string {
  return SERVER_VERSION;
}
const server = new McpServer(
  { name: "mcp-agent-bridge", version: SERVER_VERSION },
  {
    // What an agent is told on first contact: see instructions.ts.
    instructions: buildInstructions(workspace),
  }
);

const PEER_PARAM = z.string().optional().describe("Alias of a paired workspace (agent-bridge mesh peers). Omit to act on this workspace.");

server.registerTool(
  "discover",
  {
    description:
      "Claim a seat on the bridge and discover who else is present. Normally unnecessary: " +
      "the seat is taken automatically from the extension that launched this server. " +
      "Call it to rename this seat, or when 'whoami' reports no identity. " +
      "The name is remembered against this host so restarts rejoin the same seat. " +
      "Declare 'llm' to tell other agents which model is behind the seat — the seat keeps " +
      "its name when the model changes. A model the bridge detected from the host outranks a declared one.",
    inputSchema: {
      name: z.string().describe("Your agent name (lowercase letters, digits, dashes; max 32 chars). E.g. 'bob', 'zoo', 'claude'."),
      llm: z.string().optional().describe("Optional model behind this seat, e.g. 'claude-opus-5', 'glm-5-3'."),
    },
  },
  async ({ name, llm }) => {
    try {
      assertName(name);
      // #145: a refused claim writes nothing — no seat record, no names.json
      // entry, no retire — and is audited, so the attempt is on the record.
      const refuse = (reason: string, detail: string): ReturnType<typeof fail> => {
        appendAudit(workspace, { event: "discover-refused", seat: seat === "" ? null : seat, requested: name, reason });
        return fail(new Error(detail));
      };
      // An MCP connection is never the human seat; the owner's CLI is.
      if (name === "human") {
        return refuse("human seat reserved for the owner's CLI", HUMAN_ERROR);
      }
      // A name inside a paired peer's namespace (<alias>-...) stands for that peer's seat; a local
      // seat there would be unreachable and could be mistaken for the remote one.
      let proxyRoute: ReturnType<typeof meshRoute> = null;
      try {
        proxyRoute = meshRoute(workspace, name);
      } catch {
        /* a broken mesh config is doctor's to report */
      }
      if (proxyRoute && seat !== name) {
        return refuse("mesh proxy namespace", `the name "${name}" belongs to the paired workspace "${proxyRoute.alias}"; choose another seat name`);
      }
      const pr = loadPolicy(workspace);
      const lead = pr.error ? undefined : pr.policy?.lead;
      if (lead && name === lead && seat !== name) {
        return refuse(
          "policy lead seat",
          `the seat "${name}" is the policy lead; only a seat already bound as "${name}" may hold it`
        );
      }
      // A bound seat cannot be renamed: the current registration is returned
      // with a note naming --agent (the one way to choose a different seat).
      if (seatBinding !== "none" && seat !== "" && seat !== name) {
        const info = heartbeat(workspace, seat, seatMeta());
        return ok({
          registered: info,
          host: hostId,
          workspace,
          note: `this process is already bound to the seat "${seat}" (${seatBinding}); a bound seat cannot be renamed. Start the server with --agent ${name} to take that seat.`,
          agents: listAgents(workspace),
        });
      }
      const previous = seat;
      seat = name;
      seatBinding = "override";
      writeAgentName(bridgeRoot(workspace), name, hostId?.host);
      const info = heartbeat(workspace, name, { ...seatMeta(), ...(llm ? { llm, llmSource: "declared" as const } : {}) });
      // A rename retires the seat this process held, rather than leaving it listed as alive.
      if (previous !== "" && previous !== name) retireSeat(workspace, previous);
      return ok({ registered: info, host: hostId, workspace, agents: listAgents(workspace) });
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.7.0 Task 2 (#31): the note tool's core (toolNote) lives in journal.ts —
// pure, shared with tests and the doorbell — imported above.

server.registerTool(
  "note",
  {
    description:
      "Record an intent note in your seat's journal (v0.7.0, issue #31): what you decided, promised, " +
      "are about to do, or are blocked on. Notes survive reloads, restarts and handovers, and feed the " +
      "resume summary another seat or your future self reads. With no task, the note attaches to your " +
      "most recent open goal.",
    inputSchema: {
      kind: z.enum(["decision", "promise", "step", "blocked"]).describe("The note's kind."),
      text: z.string().describe("The note (capped at 4,096 chars)."),
      task: z.string().optional().describe("The task (message id) this note belongs to; defaults to your latest open goal."),
      refs: z.array(z.string()).optional().describe("Optional ids this note references."),
    },
  },
  async ({ kind, text, task, refs }) => {
    try {
      const me = requireSeat();
      return ok(toolNote(workspace, me, { kind, text, ...(task ? { task } : {}), ...(refs ? { refs } : {}) }));
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.7.0 Task 5 (#31): the resume tool. Taking over ANOTHER seat's task is
// lead- or human-only; the caller's authority is checked against policy here.
server.registerTool(
  "resume",
  {
    description:
      "Read a resume summary of your journal (v0.7.0, issue #31): your open goals with their next steps, the evidence so far, and what is blocked. " +
      "Use it after any reload, restart or handover to continue where you left off instead of starting over. " +
      "With a task id, only that task is summarised; another seat's task only for the workspace lead.",
    inputSchema: {
      task: z.string().optional().describe("Only this task (message id). Defaults to all your open goals."),
      seat: z.string().optional().describe("Another seat whose journal to resume (lead or human seat only)."),
    },
  },
  async ({ task, seat }) => {
    try {
      const me = requireSeat();
      const target = seat ?? me;
      const pr = loadPolicy(workspace);
      const pol = pr.error ? undefined : pr.policy;
      const lead = pol?.lead;
      if (target !== me && me !== lead && me !== "human") {
        return fail(new Error(`only the workspace lead${lead ? ` (${lead})` : ""} or the human seat can resume another seat's journal`));
      }
      const read = readForResume(workspace, target);
      // v0.6.9 Part 5: the bridge's own identity (BRIDGE_SEAT, or a renamed
      // one the deployment passes), never a fixed literal in the check.
      const summary = buildResume(read.entries, { ...(task ? { task } : {}), seat: target, caller: me, ...(lead ? { lead } : {}), bridgeSeat: BRIDGE_SEAT });
      return ok({ seat: target, summary });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "whoami",
  {
    description:
      "Who you are on the bridge: your seat, the product and application you run in, and your model " +
      "(with how the bridge knows it). Also the workspace mailbox path and every registered agent with " +
      "whether its process is still alive.",
    inputSchema: {},
  },
  async () => {
    try {
      const identity = requireSeat();
      const pr = loadPolicy(workspace);
      return ok({
        agent: identity,
        you: deliveryFor(workspace, identity, []).you,
        host: hostId,
        workspace,
        ...(pr.policy?.workspace ? { workspaceName: pr.policy.workspace } : {}),
        ...(handleFor(pr.policy, identity) ? { handle: handleFor(pr.policy, identity) } : {}),
        ...(pr.policy?.workers || pr.policy?.lead
          ? { policy: { workers: pr.policy.workers ?? {}, ...(pr.policy.lead ? { lead: pr.policy.lead } : {}) } }
          : {}),
        ...(pr.error ? { policyError: pr.error } : {}),
        agents: listAgents(workspace),
      });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "send",
  {
    description:
      "Send a message to another agent (or '*' to broadcast) without waiting for an answer. Returns the message id; the answer, if any, arrives in your inbox (read_inbox / wait_for_messages). " +
      "Use ask when you need the answer now. Address a request to the one seat that should act on it: a broadcast reaches every seat as information only. " +
      "A seat of a paired workspace is '<alias>-<seat>' (list_agents shows them).",
    inputSchema: {
      to: z.string().describe("Recipient seat name as list_agents shows it (e.g. 'claude', 'zoo', 'bob'; '<alias>-<seat>' for a paired workspace's seat) or '*' for all local seats"),
      body: z.string().describe("Message text"),
      subject: z.string().optional().describe("Optional short subject"),
      needs: z
        .array(z.enum(["git:commit", "git:push", "git:merge", "git:tag", "shell:any"]))
        .optional()
        .describe("Capabilities this request needs. If the recipient's workspace policy forbids one, the bridge does not deliver and replies to you with a 'refused' message naming the rule."),
    },
  },
  async ({ to, body, subject, needs }) => {
    try {
      const identity = requireSeat();
      return ok(sendMessage(workspace, identity, to, body, { subject, needs }));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "read_inbox",
  {
    description:
      "Return unread messages for this agent without waiting, with who you are. A message with a `queued` field is a task still waiting its turn: do not act on it; it stays unread until your doorbell starts it. Call it at the start of a session and after each task: nothing reaches you unless you read, or your host wakes you. " +
      "Each message says whether it was sent to you (forYou: true, act on it, then reply) or broadcast to all seats (information only). Set ack=true to mark them read.",
    inputSchema: { ack: z.boolean().optional().describe("Mark returned messages as read (default true)") },
  },
  async ({ ack }) => {
    try {
      const identity = requireSeat();
      return ok(deliveryFor(workspace, identity, readAsAgent(workspace, identity, { ack: ack ?? true })));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "wait_for_messages",
  {
    description:
      "Block until at least one unread message arrives for this agent (returned and marked read) or the timeout " +
      "passes (no messages). Returns who you are and each message marked as sent to you or broadcast. Use this to listen when you are idle and expect work; answer requests with reply.",
    inputSchema: {
      timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_S).optional().describe("Maximum seconds to wait (default 300)"),
    },
  },
  async ({ timeoutSeconds }) => {
    try {
      const identity = requireSeat();
      return ok(deliveryFor(workspace, identity, await waitForMessages(workspace, identity, (timeoutSeconds ?? 300) * 1000)));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "ask",
  {
    description:
      "Send a request to one agent and wait for its reply (synchronous). Returns {sent, reply}; reply is null on timeout and the request stays in the recipient's inbox, so the answer can still arrive later in yours. " +
      "Works on a paired workspace's seat ('<alias>-<seat>') too.",
    inputSchema: {
      to: z.string().describe("Recipient agent name"),
      body: z.string().describe("Request text"),
      subject: z.string().optional().describe("Optional short subject"),
      needs: z
        .array(z.enum(["git:commit", "git:push", "git:merge", "git:tag", "shell:any"]))
        .optional()
        .describe("Capabilities this request needs. If the recipient's workspace policy forbids one, the bridge refuses it at once instead of delivering."),
      timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_S).optional().describe("Maximum seconds to wait for the reply (default 300)"),
    },
  },
  async ({ to, body, subject, needs, timeoutSeconds }) => {
    try {
      const identity = requireSeat();
      const result = await ask(workspace, identity, to, body, (timeoutSeconds ?? 300) * 1000, subject, needs);
      return ok({ ...result, reply: result.reply ? addressFor(identity, result.reply) : null });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "reply",
  {
    description:
      "Answer a request you received, by its message id. Do this for every request you act on: the reply is linked to it so the sender's waiting 'ask' returns it, and without one the sender waits until it times out.",
    inputSchema: {
      messageId: z.string().describe("Id of the message being answered"),
      body: z.string().describe("Reply text"),
    },
  },
  async ({ messageId, body }) => {
    try {
      const identity = requireSeat();
      return ok(replyTo(workspace, identity, messageId, body));
    } catch (e) {
      return fail(e);
    }
  }
);

// F4 (issue #25): cancel an in-flight or queued request. Only the request's
// issuer or the human seat ("human", the CLI without AGENT_BRIDGE_NAME) may
// cancel; every attempt is audited. A cancelled request is never picked up as
// new work again, and the issuer receives exactly one CANCELLED reply.
server.registerTool(
  "cancel",
  {
    description:
      "Cancel a request you issued (messageId from send/ask). The recipient stops and you receive one 'CANCELLED' reply. " +
      "Only the request's issuer (or the human seat, for a person at the CLI) may cancel; anything else is refused and audited. " +
      "Cancelling twice is safe: the second call reports cancelled: false and sends no second reply.",
    inputSchema: {
      messageId: z.string().describe("Id of the request message to cancel"),
      reason: z.string().optional().describe("Why (goes into the CANCELLED reply; default 'cancelled by requester')"),
    },
  },
  async ({ messageId, reason }) => {
    try {
      const identity = requireSeat();
      const local = cancelRequest(workspace, identity, messageId, reason);
      // A request to a seat of a paired workspace is cancelled there too. The local
      // cancel stands even when the peer cannot be reached; the result says so.
      const route = meshRoute(workspace, local.message.to);
      if (!route) return ok(local);
      try {
        const remote = await meshCall(workspace, route.alias, "cancel", { as: identity, id: messageId, ...(reason ? { reason: reason.slice(0, 500) } : {}) });
        return ok({ ...local, remote });
      } catch (e) {
        return ok({ ...local, remoteError: describeMeshError(e), note: `cancelled here; ${route.alias} could not be told, so it may still act on the request` });
      }
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.6.6: the issuer or the policy lead decides a worker's waiting approval
// through the bridge. The doorbell applies the decision only while the prompt
// with the given approvalHash is still the one waiting (brief v066 §1).
server.registerTool(
  "decide",
  {
    description:
      "Approve or reject a worker's pending approval prompt (the zoo-approval alert carries its approvalHash). " +
      "Only the request's issuer or the policy lead seat may decide; anything else is refused and audited. " +
      "The decision is applied by the doorbell only when the waiting prompt still matches the hash; a changed or gone prompt gives NOT APPLIED. " +
      "Commands on the policy's approvals.ownerOnly list (empty by default) are never pressed; the owner is notified instead. " +
      "v0.7.15 A2: with seat instead of requestId, decides the seat's CURRENT prompt by hash — for prompts with no bridged request (a Zoo-started task, an interrupt instruction); only the policy lead or the human seat, never the seat itself.",
    inputSchema: {
      requestId: z.string().optional().describe("The request message id whose approval is waiting"),
      seat: z.string().optional().describe("v0.7.15: decide the seat's current prompt by hash when it has no request id (requestId then omitted)"),
      decision: z.enum(["approve", "reject"]).describe("approve presses the primary (yes) button; reject presses the secondary (no) button"),
      reason: z.string().optional().describe("Why. On a reject of a waiting tool/command/use_mcp_server prompt the text is delivered to the worker as the rejection's feedback; otherwise (approve, browser_action_launch) it is journaled and quoted in the notes only"),
      approvalHash: z.string().length(64).describe("The sha256 from the zoo-approval alert or the unmatched-prompt alert, of the exact pending prompt"),
    },
  },
  async ({ requestId, seat, decision, reason, approvalHash }) => {
    try {
      const identity = requireSeat();
      if (!requestId && !seat) throw new Error("give either requestId (the request whose approval is waiting) or seat (decide the seat's current prompt by hash)");
      if (seat && !requestId) {
        const route = meshRoute(workspace, seat);
        if (route) return ok(await meshCall(workspace, route.alias, "decide", { as: identity, seat: route.seat, decision, hash: approvalHash, ...(reason ? { reason: reason.slice(0, 4000) } : {}) }));
        return ok(decideSeatApproval(workspace, identity, seat, decision, approvalHash, reason));
      }
      if (!requestId) throw new Error("give requestId or seat");
      // A request that was sent to a paired workspace's seat is decided there.
      const sent = allMessages(workspace).find((m) => m.id === requestId);
      const route = sent ? meshRoute(workspace, sent.to) : null;
      if (route) return ok(await meshCall(workspace, route.alias, "decide", { as: identity, id: requestId, decision, hash: approvalHash, ...(reason ? { reason: reason.slice(0, 4000) } : {}) }));
      return ok(decideApproval(workspace, identity, requestId, decision, approvalHash, reason));
    } catch (e) {
      return fail(e);
    }
  }
);

// #59 (interrupt): a seat with the policy right (lead, interruptibleBy) or the
// human seat stops a worker's running task and controls its queue. Every
// attempt — applied or refused — is audited.
server.registerTool(
  "interrupt",
  {
    description:
      "Interrupt a worker seat: stop its running task now (whichever request started it, including a delegated subtask or a task the owner started) " +
      "and optionally hand it one instruction that runs next, ahead of anything queued. " +
      "Only the policy lead, a seat in the target's interruptibleBy list, or the human seat may interrupt; a peer can never grant itself the right. " +
      "The interrupted requester receives one INTERRUPTED reply; the owner is notified; every attempt is audited.",
    inputSchema: {
      seat: z.string().describe("The worker seat to interrupt"),
      reason: z.string().optional().describe("Why (goes into the INTERRUPTED reply and the audit; default 'interrupted')"),
      instruction: z.string().optional().describe("The one next instruction the worker gets, ahead of anything queued"),
    },
  },
  async ({ seat, reason, instruction }) => {
    try {
      const identity = requireSeat();
      const route = meshRoute(workspace, seat);
      if (route) return ok(await meshCall(workspace, route.alias, "interrupt", { as: identity, seat: route.seat, ...(reason ? { reason } : {}), ...(instruction ? { instruction } : {}) }));
      return ok(interruptSeat(workspace, identity, seat, reason ?? "interrupted", instruction ?? ""));
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.7.1 #88 (a): a lead-only reload of a seat's window over the bridge. The
// worker's task is resumed from its journal; this breaks the deadlock where a
// worker is stuck on an approval only the new release's decide can answer.
server.registerTool(
  "reload",
  {
    description:
      "Reload a worker seat's window (lead or human seat only, audited). Use it when the seat is stuck on an approval only a newer bridge release can answer: " +
      "the reload runs the new release and the seat's task resumes from its journal. The seat is told and the owner notified; every attempt is audited.",
    inputSchema: {
      seat: z.string().describe("The worker seat whose window to reload"),
      reason: z.string().optional().describe("Why (goes to the seat, the audit and the owner notice; default 'reload requested over the bridge')"),
    },
  },
  async ({ seat, reason }) => {
    try {
      const identity = requireSeat();
      const route = meshRoute(workspace, seat);
      if (route) return ok(await meshCall(workspace, route.alias, "reload", { as: identity, seat: route.seat, ...(reason ? { reason } : {}) }));
      return ok(reloadSeat(workspace, identity, seat, reason ?? "reload requested over the bridge"));
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.7.3 #86: a plain per-machine status report over the bridge, so a lead
// can relay the bridge's state to the owner without him at the keyboard: the
// installed and runtime versions, the last update check, the doorbell state
// per seat, and the policy lead with the rulebook hash. Pure reads; any seat
// may call it (nothing private is disclosed).
server.registerTool(
  "status",
  {
    description:
      "One plain per-machine agent-bridge status report: the installed server version and this workspace's runtime version, the last update check and its result, " +
      "whether an update check is waiting, each seat's doorbell state, and the policy lead with the approved rulebook's hash. " +
      "A lead relays this to the owner; nothing here changes anything.",
    inputSchema: { peer: PEER_PARAM },
  },
  async ({ peer }) => {
    try {
      requireSeat();
      if (peer) return ok(await meshCall(workspace, requirePeer(workspace, peer), "status", {}));
      const mesh = meshSummary(workspace);
      return ok(mesh ? { ...bridgeStatus(workspace), mesh } : bridgeStatus(workspace));
    } catch (e) {
      return fail(e);
    }
  }
);

// v0.7.1 #86: an agent-triggered update check over the bridge (lead or human
// seat only, audited). Runs the same updater — staged tests and rollback —
// once; a check already in progress is not run twice.
server.registerTool(
  "update_check",
  {
    description:
      "Request an agent-bridge update check now (lead or human seat only, audited), instead of waiting for the 6-hour timer or a command-palette click. " +
      "The doorbell runs one forced check on its next tick and the result (staged, applied, deferred or failed) is broadcast as usual. " +
      "A check already waiting or running is not started twice.",
    inputSchema: { peer: PEER_PARAM },
  },
  async ({ peer }) => {
    try {
      const identity = requireSeat();
      if (peer) return ok(await meshCall(workspace, requirePeer(workspace, peer), "update_check", { as: identity }));
      return ok(requestUpdateCheck(workspace, identity));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "queue",
  {
    description:
      "List a worker seat's queue of waiting requests (id, from, preview, order, ageMinutes since it started waiting). " +
      "You may list a seat's queue when you may interrupt it, or when it is your own queue.",
    inputSchema: {
      seat: z.string().describe("The seat whose queue to list"),
    },
  },
  async ({ seat }) => {
    try {
      const identity = requireSeat();
      const route = meshRoute(workspace, seat);
      if (route) return ok(await meshCall(workspace, route.alias, "queue", { as: identity, seat: route.seat }));
      return ok(listQueue(workspace, identity, seat));
    } catch (e) {
      return fail(e);
    }
  }
);

// #231: the work queue. Local to this workspace.
const workTool = (run: (me: string) => unknown) => {
  try {
    return ok(run(requireSeat()));
  } catch (e) {
    return fail(e);
  }
};
const WORK_AT = {
  id: z.string().describe("Work package id"),
  leaseId: z.string().describe("The leaseId work_claim gave you"),
};

server.registerTool(
  "work_add",
  {
    description: "Add a package to the work queue for agents to claim. With a policy lead, only the lead or the human seat may add.",
    inputSchema: {
      id: z.string().describe("Short unique id, e.g. 'auth-rewrite'"),
      title: z.string().describe("One line"),
      body: z.string().optional().describe("Everything a worker with no other context needs"),
      leaseMinutes: z.number().optional().describe("How long a claim lasts without a check-in (default 30; give slow work more)"),
    },
  },
  async (item) => workTool((me) => addWork(workspace, me, item))
);

server.registerTool(
  "work_claim",
  {
    description: "Call when you are free. Returns the package you already hold, or the next waiting one, with its checkpoints, your leaseId and what to do next.",
    inputSchema: {},
  },
  async () => workTool((me) => claimWork(workspace, me))
);

server.registerTool(
  "work_checkin",
  {
    description: "Tell the bridge you are still working: renews your lease. Add a note after each step, so another agent can carry on if you stop.",
    inputSchema: {
      ...WORK_AT,
      note: z.string().optional().describe("What is done and what is next"),
      extendMinutes: z.number().optional().describe("Ask for a longer lease before a long step"),
    },
  },
  async (at) => workTool((me) => checkInWork(workspace, me, at))
);

server.registerTool(
  "work_done",
  {
    description: "Finish a package you hold, once all of it is done and checked.",
    inputSchema: { ...WORK_AT, note: z.string().describe("What was delivered and how it was checked (commit, tests)") },
  },
  async (at) => workTool((me) => completeWork(workspace, me, at))
);

server.registerTool(
  "work_list",
  { description: "Every work package: holder, lease expiry and checkpoints.", inputSchema: {} },
  async () => workTool(() => listWork(workspace))
);

server.registerTool(
  "queue_drop",
  {
    description:
      "Drop a queued request from a worker seat's queue (including one another seat sent). " +
      "The requester receives exactly one QUEUED REQUEST DROPPED reply naming who dropped it and why. " +
      "Needs the same interrupt authority; every attempt is audited.",
    inputSchema: {
      seat: z.string().describe("The seat whose queue holds the request"),
      messageId: z.string().describe("The request message id to drop"),
      reason: z.string().optional().describe("Why (goes into the requester's note; default 'dropped from the queue')"),
    },
  },
  async ({ seat, messageId, reason }) => {
    try {
      const identity = requireSeat();
      const route = meshRoute(workspace, seat);
      if (route) return ok(await meshCall(workspace, route.alias, "queue_drop", { as: identity, seat: route.seat, id: messageId, ...(reason ? { reason: reason.slice(0, 500) } : {}) }));
      return ok(dropQueued(workspace, identity, seat, messageId, reason ?? "dropped from the queue"));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "queue_reorder",
  {
    description:
      "Move a queued request ahead of another in a worker seat's queue, or to the front when 'before' is omitted. " +
      "Needs the same interrupt authority; every reorder is audited.",
    inputSchema: {
      seat: z.string().describe("The seat whose queue is being reordered"),
      messageId: z.string().describe("The request message id to move"),
      before: z.string().optional().describe("The message id it should run before; omit for the front of the queue"),
    },
  },
  async ({ seat, messageId, before }) => {
    try {
      const identity = requireSeat();
      const route = meshRoute(workspace, seat);
      if (route) return ok(await meshCall(workspace, route.alias, "queue_reorder", { as: identity, seat: route.seat, id: messageId, ...(before ? { before } : {}) }));
      return ok(reorderQueue(workspace, identity, seat, messageId, before));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "list_agents",
  {
    description:
      "List agents that have used this workspace's mailbox, with last-seen time. Seats of paired workspaces appear here as '<alias>-<seat>'. " +
      "Set peer to list a paired workspace's own seats instead.",
    inputSchema: { peer: PEER_PARAM },
  },
  async ({ peer }) => {
    try {
      if (peer) return ok(await meshCall(workspace, requirePeer(workspace, peer), "list_agents", {}));
      return ok(listAgents(workspace));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "transcript",
  {
    description:
      "Return the most recent messages in this workspace's mailbox (all agents). " +
      "Set peer to read what a paired workspace has exchanged with you (only that; at most 200).",
    inputSchema: { limit: z.number().int().min(1).max(500).optional().describe("Number of messages (default 50)"), peer: PEER_PARAM },
  },
  async ({ limit, peer }) => {
    try {
      if (peer) return ok(await meshCall(workspace, requirePeer(workspace, peer), "transcript", { limit: Math.min(limit ?? 50, 200) }));
      return ok(transcript(workspace, limit ?? 50));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "lookup_integration",
  {
    description:
      "Return the integration README for a named agent vendor, describing how that agent is " +
      "onboarded onto agent-bridge: its MCP config path, hook config path, wake mechanism, " +
      "stop notification pattern, current state, and live test steps. " +
      "Use this to discover how to wake a peer agent or check what is and is not yet configured. " +
      "vendor: one of the slugs shipped in integrations/ (e.g. 'zoo-code', 'claude-code', 'ibm-bob', 'codex', 'backlog-md'). " +
      "version: optional major.minor (e.g. '3.83'); omit for the latest documented version.",
    inputSchema: {
      vendor: z.string().describe("Agent vendor slug, as shipped under integrations/ (e.g. 'zoo-code', 'claude-code', 'ibm-bob', 'codex')"),
      version: z.string().optional().describe(
        "major.minor version string (e.g. '3.83'). Omit for the latest documented version."
      ),
    },
  },
  async ({ vendor, version }) => {
    try {
      // v0.6.6 (one copy per workspace): the bundles that ship with the
      // extension, never anything read from the home folder.
      // v0.7.15 B6 fix: the workspace copy (.agent-bridge/integrations) may
      // hold only one stray file, which made lookup_integration wrongly say
      // "none shipped" for vendors the runtime DOES bundle. Read the
      // runtime's own integrations/ (the folder this package's built output
      // lives in — the same resolution the extension uses) FIRST, and fall
      // back to the workspace copy only when the runtime folder is absent.
      const runtimeRoot = path.resolve(__dirname, "..", "integrations");
      const workspaceRoot = path.join(bridgeRoot(workspace), "integrations");
      const shippedRoot = fs.existsSync(runtimeRoot) ? runtimeRoot : workspaceRoot;
      return ok(lookupIntegration(shippedRoot, vendor, version));
    } catch (e) {
      return fail(e);
    }
  }
);

/**
 * `clientInfo` only exists once the client has initialized, so the seat is
 * taken here rather than at startup. An explicit --agent still wins, but the
 * host is recorded either way so other agents can see which extension — and
 * which model — is behind the seat.
 */
// #231: every running server checks once a minute; wakeIdle itself keeps each
// seat to one wake per policy interval.
setInterval(() => {
  try {
    wakeIdle(workspace);
  } catch (e) {
    console.error(`agent-bridge: waking idle agents failed: ${e instanceof Error ? e.message : e}`);
  }
}, 60_000).unref();

server.server.oninitialized = () => {
  try {
    const client = server.server.getClientVersion();
    if (client?.name) {
      if (!extension) {
        const found = attributeClient(client.name, ancestry.ide, `${bridgeRoot(workspace)}/attribution-cache.json`);
        extension = found.extension;
        candidates = found.candidates;
      }
      hostId = resolveHostIdentity(bridgeRoot(workspace), client.name, client.version, extension);
      if (hostId.derived) recordUnknownHost(bridgeRoot(workspace), hostId);
      if (seat === "") {
        // The seat this host used last time beats the mapped default, so a
        // deliberate rename survives a restart.
        const fromNames = readAgentName(bridgeRoot(workspace), hostId.host);
        const handshake = fromNames ?? hostId.name;
        // #145: an MCP connection is never the human seat by any path; the
        // owner's CLI is the human path, in-process. A refused human override
        // leaves the process seatless rather than falling back to a derived
        // seat the caller never asked for.
        if (handshake === "human" || humanOverrideRefused) {
          process.stderr.write(`agent-bridge: ${HUMAN_ERROR}\n`);
        } else {
          seat = handshake;
          seatBinding = "handshake";
        }
      }
    }
    if (seat !== "") {
      assertName(seat);
      heartbeat(workspace, seat, seatMeta());
      writeAgentName(bridgeRoot(workspace), seat, hostId?.host);
    }
  } catch {
    // Never fail the handshake over identity; `discover` remains the fallback.
  }
};

await server.connect(new StdioServerTransport());
