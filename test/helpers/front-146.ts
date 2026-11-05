// #146 test helpers, shared by v146-front-timeout.test.ts and
// v146-front-ask.test.ts. The tests are split across two files because on
// Node 20 the runner's --test-timeout (120 s) also limits each whole FILE, and
// the two calls that must outlast the SDK's 60 s default cannot share one.
//
// Every test uses the REAL front (server/src/front.ts) against a REAL core
// child process, started exactly the way test/front.test.ts starts them:
// InMemoryTransport towards the front's agent side, StdioClientTransport
// (inside core-manager) towards the core. Folders come from the tracked
// temp-dir helper (#113).
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./temp-dir.js";
import { Client } from "../../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { z } from "../../server/node_modules/zod/v3/index.js";

// The front's own anyResult (front.ts header note): a passthrough zod/v3
// object is the verbatim pass-through shape the SDK's safeParse accepts.
export const anyResult = z.object({}).passthrough();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SDK = (p: string) => path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p);
const pathToFile = (p: string) => `file://${p.split(path.sep).join("/")}`;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The SDK's DEFAULT_REQUEST_TIMEOUT_MSEC (dist/esm/shared/protocol.js:8) is
 * 60,000 ms — not exported, so re-measured from the same constant the defect
 * is about. If the SDK ever changes the default, this line follows it.
 */
export const SDK_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A fake core "release" for #146: `slow` waits `ms` then answers;
 * `wait_for_messages` answers after `replyAfterMs`; `never` never answers and
 * records the abort it receives in `cancelLog`. Written with the SDK's own
 * McpServer + StdioServerTransport, the same way front.test.ts builds its
 * releases.
 */
export function makeCore(name: string, cancelLog: string): string {
  const dir = mkdtemp(`ab-146-${name}-`);
  const script = path.join(dir, "server", "build", "index.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ name: "fake-core", version: "1.0.0", type: "module", main: "build/index.js" }) + "\n");
  fs.writeFileSync(
    script,
    [
      `import * as fs from "node:fs";`,
      `import { McpServer } from ${JSON.stringify(pathToFile(SDK("server/mcp.js")))}`,
      `import { StdioServerTransport } from ${JSON.stringify(pathToFile(SDK("server/stdio.js")))}`,
      `import { z } from ${JSON.stringify(pathToFile(path.join(root, "server", "node_modules", "zod", "index.js")))}`,
      `const CANCEL_LOG = ${JSON.stringify(cancelLog)};`,
      `const server = new McpServer({ name: ${JSON.stringify(name)}, version: "1.0.0" });`,
      `server.registerTool("slow", { description: "wait then answer", inputSchema: { ms: z.number(), tag: z.string().optional() } }, async ({ ms, tag }) => { await new Promise((r) => setTimeout(r, Number(ms))); return { content: [{ type: "text", text: tag ? String(tag) : "done" }] }; });`,
      // A wait-tool name over the wire. It answers after replyAfterMs, so a
      // reply later than the front's default proves the front applied
      // timeoutSeconds + margin for this tool name.
      `server.registerTool("wait_for_messages", { description: "fake wait", inputSchema: { timeoutSeconds: z.number().optional(), replyAfterMs: z.number() } }, async ({ replyAfterMs }) => { await new Promise((r) => setTimeout(r, Number(replyAfterMs))); return { content: [{ type: "text", text: "waited" }] }; });`,
      // A cancelled client sends notifications/cancelled over the wire
      // (dist/esm/shared/protocol.js:705-711). The SDK's Protocol consumes it
      // with its own registered CancelledNotificationSchema handler
      // (protocol.js:27-29 -> _oncancel at protocol.js:173), so the
      // observable effect on the SERVER side is the abort signal the
      // request's handler received (protocol.js:338-343). The never tool
      // waits on that signal: if the front forwarded the abort, this fires.
      `server.registerTool("never", { description: "never answers", inputSchema: {} }, async (_args, extra) => {`,
      `  await new Promise((resolve) => {`,
      `    const timer = setInterval(() => { fs.appendFileSync(CANCEL_LOG + ".heartbeat", "."); }, 5000);`,
      `    extra.signal.addEventListener("abort", () => { clearInterval(timer); fs.appendFileSync(CANCEL_LOG, JSON.stringify({ requestId: String(extra.requestId ?? "?"), reason: String(extra.signal.reason) }) + "\\n"); resolve(undefined); });`,
      `  });`,
      `  return { content: [{ type: "text", text: "cancelled" }] };`,
      `});`,
      `await server.connect(new StdioServerTransport());`,
      ``,
    ].join("\n"),
  );
  return dir;
}

/** Start the real front against the given release, with a real agent-side
 * Client over InMemoryTransport (front.test.ts's own pattern).
 * `forwardDefaultTimeoutMs` lowers the front's non-wait default for a test. */
export async function startFront(releaseDir: string, forwardDefaultTimeoutMs?: number) {
  const { startFront: start } = await import("../../server/src/front.js");
  const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
  const front = await start({ releaseDir: () => releaseDir, drainMs: 8000, transport: frontSide, coreArgs: [], forwardDefaultTimeoutMs });
  const agent = new Client({ name: "test-agent", version: "1.0.0" });
  await agent.connect(agentSide);
  // The AGENT-side request also takes RequestOptions (client/index.d.ts:431):
  // without its own timeout the agent would die at the same 60 s default the
  // defect is about, and the test would prove nothing about the front.
  const call = (name: string, args: Record<string, unknown> = {}, timeoutMs?: number) =>
    agent.request({ method: "tools/call", params: { name, arguments: args } } as never, anyResult as never, timeoutMs ? { timeout: timeoutMs } : undefined);
  return { front, agent, call };
}

/** A fresh cancel-log path in a tracked temp folder. */
export const cancelLogPath = () => path.join(mkdtemp("ab-146-logs-"), "cancel.log");
