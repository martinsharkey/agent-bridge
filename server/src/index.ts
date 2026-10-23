#!/usr/bin/env node
/**
 * mcp-agent-bridge/src/index.ts
 *
 * MCP stdio server exposing the workspace agent mailbox. Each agent's MCP
 * config launches it with its own identity:
 *   node .../build/index.js --agent <name> [--workspace <workspace root>]
 * Workspace: --workspace, else $CLAUDE_PROJECT_DIR (set by Claude Code for MCP
 * servers), else the current directory.
 * The identity is fixed per process; callers cannot send as another agent.
 *
 * Grounding: McpServer + StdioServerTransport + registerTool and the
 * `isError: true` failure contract — MCP TypeScript SDK docs/server.md
 * ("Tools", "registerTool", error example); zod input schemas — zod v3 README.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as path from "node:path";
import {
  assertName,
  heartbeat,
  listAgents,
  sendMessage,
  readInbox,
  waitForMessages,
  ask,
  replyTo,
  transcript,
  discoverWorkspace,
  readAgentName,
  writeAgentName,
  bridgeRoot,
  type Message,
} from "./mailbox.js";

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

// Resolve agent identity: explicit arg > env var > persisted .name file in the mailbox
const rawAgent = arg("agent") ?? process.env.AGENT_BRIDGE_NAME ?? "";
const persistedName = rawAgent === "" ? readAgentName(bridgeRoot(workspace)) : null;
const agent = rawAgent !== "" ? rawAgent : (persistedName ?? "");

// Only validate now if we have an identity — if not, a `discover` tool call will set it
if (agent !== "") assertName(agent);

const MAX_WAIT_S = 3600;
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true as const,
});
const brief = (m: Message) => m;

const server = new McpServer({ name: "mcp-agent-bridge", version: "0.2.0" });

server.registerTool(
  "discover",
  {
    description:
      "Register this agent on the bridge and discover who else is present. " +
      "Call this first if you have no pre-configured --agent identity. " +
      "Provide your name; it is persisted in the workspace mailbox so future restarts " +
      "find it automatically without needing --agent. Returns workspace path and all registered agents.",
    inputSchema: {
      name: z.string().describe("Your agent name (lowercase letters, digits, dashes; max 32 chars). E.g. 'bob', 'zoo', 'gemini'."),
    },
  },
  async ({ name }) => {
    try {
      assertName(name);
      // Mutate the runtime identity for this process
      (globalThis as Record<string, unknown>)["_bridgeAgent"] = name;
      writeAgentName(bridgeRoot(workspace), name);
      heartbeat(workspace, name);
      return ok({ registered: name, workspace, agents: listAgents(workspace) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "whoami",
  { description: "Return this agent's bridge identity, workspace mailbox path and registered agents.", inputSchema: {} },
  async () => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      heartbeat(workspace, identity);
      return ok({ agent: identity, workspace, agents: listAgents(workspace) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "send",
  {
    description: "Send a message to another agent in this workspace (or '*' to broadcast). Returns the message id.",
    inputSchema: {
      to: z.string().describe("Recipient agent name (e.g. 'claude', 'zoo', 'bob') or '*' for all agents"),
      body: z.string().describe("Message text"),
      subject: z.string().optional().describe("Optional short subject"),
    },
  },
  async ({ to, body, subject }) => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      return ok(brief(sendMessage(workspace, identity, to, body, { subject })));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "read_inbox",
  {
    description: "Return unread messages addressed to this agent without waiting. Set ack=true to mark them read.",
    inputSchema: { ack: z.boolean().optional().describe("Mark returned messages as read (default true)") },
  },
  async ({ ack }) => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      return ok(readInbox(workspace, identity, { ack: ack ?? true }));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "wait_for_messages",
  {
    description:
      "Block until at least one unread message arrives for this agent (returned and marked read) or the timeout passes (returns []). Use this to listen.",
    inputSchema: {
      timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_S).optional().describe("Maximum seconds to wait (default 300)"),
    },
  },
  async ({ timeoutSeconds }) => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      return ok(await waitForMessages(workspace, identity, (timeoutSeconds ?? 300) * 1000));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "ask",
  {
    description:
      "Send a message to one agent and wait for its reply (synchronous). Returns {sent, reply}; reply is null on timeout and the request stays in the recipient's inbox.",
    inputSchema: {
      to: z.string().describe("Recipient agent name"),
      body: z.string().describe("Request text"),
      subject: z.string().optional().describe("Optional short subject"),
      timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_S).optional().describe("Maximum seconds to wait for the reply (default 300)"),
    },
  },
  async ({ to, body, subject, timeoutSeconds }) => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      return ok(await ask(workspace, identity, to, body, (timeoutSeconds ?? 300) * 1000, subject));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "reply",
  {
    description: "Reply to a received message by id; the reply is linked to it so a waiting 'ask' returns it.",
    inputSchema: {
      messageId: z.string().describe("Id of the message being answered"),
      body: z.string().describe("Reply text"),
    },
  },
  async ({ messageId, body }) => {
    try {
      const identity = (globalThis as Record<string, unknown>)["_bridgeAgent"] as string | undefined ?? agent;
      if (!identity) return fail(new Error("No identity set. Call 'discover' first with your agent name."));
      return ok(brief(replyTo(workspace, identity, messageId, body)));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "list_agents",
  { description: "List agents that have used this workspace's mailbox, with last-seen time.", inputSchema: {} },
  async () => {
    try {
      return ok(listAgents(workspace));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "transcript",
  {
    description: "Return the most recent messages in this workspace's mailbox (all agents).",
    inputSchema: { limit: z.number().int().min(1).max(500).optional().describe("Number of messages (default 50)") },
  },
  async ({ limit }) => {
    try {
      return ok(transcript(workspace, limit ?? 50));
    } catch (e) {
      return fail(e);
    }
  }
);

if (agent !== "") heartbeat(workspace, agent);
await server.connect(new StdioServerTransport());
