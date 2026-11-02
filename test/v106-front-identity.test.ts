// #106: worker reports must not arrive as from: "agent-bridge-front" behind
// the v0.7.0 front end. The core derives its seat from the initialize its MCP
// client sends: the SDK's Client.connect() runs its own initialize with the
// Client's clientInfo BEFORE the front replays the agent's, so a Client named
// "agent-bridge-front" (core-manager.ts) made the core take the phantom seat.
// The fix: the front's Client carries the AGENT's own clientInfo (from the
// initialize the front captured), so the core's oninitialized sees the agent,
// never the front. The front itself never registers a seat.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { z } from "../server/node_modules/zod/v3/index.js";
// The front's own anyResult (front.ts header note): a passthrough zod/v3
// object is the verbatim pass-through shape the SDK's safeParse accepts.
const anyResult = z.object({}).passthrough();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SDK = (p: string) => path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p);
const pathToFile = (p: string) => `file://${p.split(path.sep).join("/")}`;

/**
 * A fake core that records the clientInfo of EVERY initialize it receives and
 * answers a `whoami`-style tool with the FIRST one (the handshake the core's
 * oninitialized would have seen — the one that decides the seat).
 */
function makeRecordingCore(name: string): string {
  const dir = mkdtemp(`ab-identity-${name}-`);
  const script = path.join(dir, "server", "build", "index.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ name: "fake-core", version: "1.0.0", type: "module" }) + "\n");
  fs.writeFileSync(
    script,
    [
      `import { McpServer } from ${JSON.stringify(pathToFile(SDK("server/mcp.js")))}`,
      `import { StdioServerTransport } from ${JSON.stringify(pathToFile(SDK("server/stdio.js")))}`,
      `let firstClient = null;`,
      `const seen = [];`,
      `const server = new McpServer({ name: ${JSON.stringify(name)}, version: "1.0.0" });`,
      `server.server.oninitialized = () => { const c = server.server.getClientVersion(); seen.push(c?.name); if (firstClient === null) firstClient = c?.name ?? null; };`,
      `server.registerTool("whoami", { description: "the client the core saw at its first initialize", inputSchema: {} }, async () => ({ content: [{ type: "text", text: JSON.stringify({ firstClient, seen }) }] }));`,
      `await server.connect(new StdioServerTransport());`,
      ``,
    ].join("\n"),
  );
  return dir;
}

describe("#106: the front passes the worker's identity through; no phantom seat", () => {
  it("behind the front, the core's first initialize carries the agent's clientInfo, not agent-bridge-front", async () => {
    const { startFront } = await import("../server/src/front.js");
    const release = makeRecordingCore("identity-core");
    const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
    const front = await startFront({ releaseDir: () => release, drainMs: 5000, transport: frontSide, coreArgs: [] });
    try {
      // The agent's initialize names a real seat ("zoo-code"), the way the
      // extension's MCP client does (clientInfo.name from the host).
      const agent = new Client({ name: "zoo-code", version: "3.93.0" });
      await agent.connect(agentSide);
      const r = await agent.request({ method: "tools/call", params: { name: "whoami", arguments: {} } } as never, anyResult as never);
      const payload = JSON.parse((r as { content: Array<{ text: string }> }).content[0].text) as { firstClient: string | null; seen: string[] };
      assert.strictEqual(payload.firstClient, "zoo-code", `the core's seat-deciding handshake names the agent, not the front: ${JSON.stringify(payload)}`);
      assert.ok(!payload.seen.includes("agent-bridge-front"), `the front's own name never reaches the core: ${JSON.stringify(payload)}`);
      await agent.close();
    } finally {
      await front.stop();
    }
  }, 30000);
});
