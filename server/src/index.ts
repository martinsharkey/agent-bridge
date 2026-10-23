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
  type Message,
} from "./mailbox.js";

export * from "./mailbox.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const agent = arg("agent") ?? process.env.AGENT_BRIDGE_NAME ?? "";
const workspace = path.resolve(arg("workspace") ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
assertName(agent);

const MAX_WAIT_S = 3600;
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true as const,
});
const brief = (m: Message) => m;

const server = new McpServer({ name: "mcp-agent-bridge", version: "0.1.0" });

server.registerTool(
  "whoami",
  { description: "Return this agent's bridge identity, workspace mailbox path and registered agents.", inputSchema: {} },
  async () => {
    try {
      heartbeat(workspace, agent);
      return ok({ agent, workspace, agents: listAgents(workspace) });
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
      return ok(brief(sendMessage(workspace, agent, to, body, { subject })));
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
      return ok(readInbox(workspace, agent, { ack: ack ?? true }));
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
      return ok(await waitForMessages(workspace, agent, (timeoutSeconds ?? 300) * 1000));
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
      return ok(await ask(workspace, agent, to, body, (timeoutSeconds ?? 300) * 1000, subject));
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
      return ok(brief(replyTo(workspace, agent, messageId, body)));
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

heartbeat(workspace, agent);
await server.connect(new StdioServerTransport());
