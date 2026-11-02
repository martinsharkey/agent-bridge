// v0.7.0 Task 11 (#31): the MCP front end. A fixed, rarely-changed front
// (server/src/front.ts) owns the agent's stdio connection and forwards
// JSON-RPC to a swappable core child process started from the installed
// release folder. A swap must never close the agent-side transport, never
// lose or duplicate a message, let in-flight calls finish on the core that
// received them, and send notifications/tools/list_changed when the tool
// list changes. A core that fails to start leaves the old core serving and
// reports "failed".
//
// Grounding (vendored SDK docs, installed @modelcontextprotocol/sdk 1.32.x):
// - StdioClientTransport: spawns the core and talks JSON-RPC over its
//   stdin/stdout — client.md:71-91 ("connect() calls transport.start()
//   automatically, spawning the child process").
// - tools listChanged capability and notifications/tools/list_changed —
//   protocol.md:168 ("{ tools: { listChanged: true }, ... }").
// - The SDK's own transports only; no hand-written JSON-RPC framing.
import { fileURLToPath } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SDK = (p: string) => path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A fake core "release": <dir>/server/build/index.js is a tiny MCP server
 * built with the SDK's own McpServer + StdioServerTransport (no hand-written
 * framing). Tool `which` answers with the release name; tool `slow` waits
 * `ms` then answers with the release name. `extraTool` adds a second tool so
 * release tool lists differ.
 */
function makeRelease(name: string, opts: { exitOnStart?: boolean; extraTool?: boolean } = {}) {
  const dir = mkdtemp(`ab-front-${name}-`);
  const script = path.join(dir, "server", "build", "index.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  // ESM by package.json, as the real release is: the core script uses `import`,
  // and Node 20.12 (unlike 24, which detects module syntax) needs the nearest
  // package.json to say "type": "module" or it loads the file as CommonJS.
  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ name: "fake-core", version: "1.0.0", type: "module", main: "build/index.js" }) + "\n");
  if (opts.exitOnStart) {
    fs.writeFileSync(script, "process.exit(3);\n");
  } else {
    fs.writeFileSync(
      script,
      [
        `import { McpServer } from ${JSON.stringify(pathToFile(SDK("server/mcp.js")))}`,
        `import { StdioServerTransport } from ${JSON.stringify(pathToFile(SDK("server/stdio.js")))}`,
        `import { z } from ${JSON.stringify(pathToFile(path.join(root, "server", "node_modules", "zod", "index.js")))}`,
        `const RELEASE = ${JSON.stringify(name)};`,
        `const server = new McpServer({ name: "core-" + RELEASE, version: "1.0.0" });`,
        `server.registerTool("which", { description: "which core serves this" , inputSchema: {} }, async () => ({ content: [{ type: "text", text: RELEASE }] }));`,
        opts.extraTool
          ? `server.registerTool("which2", { description: "only in this release", inputSchema: {} }, async () => ({ content: [{ type: "text", text: RELEASE + "-2" }] }));`
          : "",
        `server.registerTool("slow", { description: "wait then answer", inputSchema: { ms: z.number() } }, async ({ ms }) => { await new Promise((r) => setTimeout(r, Number(ms))); return { content: [{ type: "text", text: RELEASE }] }; });`,
        `await server.connect(new StdioServerTransport());`,
        ``,
      ].join("\n"),
    );
  }
  return dir;
}
const pathToFile = (p: string) => `file://${p.split(path.sep).join("/")}`;

describe("v0.7.0 Task 11: the front end proxies to a swappable core", () => {
  let releases: { A: string; B: string; extra: string; bad: string };
  let fronts: Array<() => Promise<void>> = [];
  before(() => {
    releases = {
      A: makeRelease("A"),
      B: makeRelease("B"),
      extra: makeRelease("extra", { extraTool: true }),
      bad: makeRelease("bad", { exitOnStart: true }),
    };
  });
  after(async () => {
    for (const stop of fronts) await stop();
    fronts = [];
  });

  /** Start a front in-process against the given release, with an agent-side
   * Client over the SDK's InMemoryTransport (the same Protocol the stdio
   * transport uses; the front's agent-side transport is injectable so the
   * test never touches real stdio). */
  async function startFront(releaseDir: string, over: Record<string, unknown> = {}) {
    const { startFront: start } = await import("../server/src/front.js");
    const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
    let current = releaseDir;
    const front = await start({
      releaseDir: () => current,
      drainMs: 8000,
      transport: frontSide,
      coreArgs: [],
      ...over,
    });
    fronts.push(() => front.stop());
    const agent = new Client({ name: "test-agent", version: "1.0.0" });
    let closed = false;
    agentSide.onclose = () => { closed = true; };
    await agent.connect(agentSide);
    return {
      front,
      agent,
      agentSide,
      get closed() { return closed; },
      setRelease: (d: string) => { current = d; },
      call: (name: string, args: Record<string, unknown> = {}) =>
        agent.callTool({ name, arguments: args }) as Promise<{ content: Array<{ type: string; text: string }> }>,
    };
  }

  it("initialize reaches the agent through the front; calls hit the core from the release folder", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A);
    const r = await s.call("which");
    assert.strictEqual(r.content[0].text, "A", "the call was served by release A's core");
    assert.ok(s.agent.getServerVersion()?.name.startsWith("core-"), `the agent saw the core's serverInfo, got ${JSON.stringify(s.agent.getServerVersion())}`);
  });

  it("a long call started before a swap finishes on the old core while a new call hits the new core", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A);
    const slow = s.call("slow", { ms: 1200 });
    await sleep(150); // the slow call is in flight on A's core
    s.setRelease(releases.B);
    const r = await s.front.swapCore();
    assert.strictEqual(r, "swapped", "the swap succeeded");
    const fresh = await s.call("which");
    assert.strictEqual(fresh.content[0].text, "B", "new requests go to the new core");
    const done = await slow;
    assert.strictEqual(done.content[0].text, "A", "the in-flight call finished on the core that received it");
  });

  it("the agent-side transport never closes during a swap", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A);
    s.setRelease(releases.B);
    await s.front.swapCore();
    s.setRelease(releases.A);
    await s.front.swapCore();
    assert.ok(!s.closed, "the agent-side transport stayed open across two swaps");
    const r = await s.call("which");
    assert.strictEqual(r.content[0].text, "A", "the agent can still talk after the swaps");
  });

  it("100 messages sent during a swap arrive exactly once", { timeout: 60000 }, async () => {
    const s = await startFront(releases.A);
    const results: string[] = [];
    const errors: unknown[] = [];
    const calls = Array.from({ length: 100 }, (_, i) =>
      s.call(i % 2 === 0 ? "which" : "slow", { ms: 5 })
        .then((r) => results.push(r.content[0].text))
        .catch((e) => errors.push(e)),
    );
    s.setRelease(releases.B);
    const r = await s.front.swapCore();
    assert.strictEqual(r, "swapped");
    await Promise.all(calls);
    assert.strictEqual(errors.length, 0, `no message lost, errors: ${errors.map(String).join("; ")}`);
    assert.strictEqual(results.length, 100, `exactly 100 replies, got ${results.length}`);
    assert.ok(results.every((x) => x === "A" || x === "B"), `every reply came from a real core, got ${JSON.stringify([...new Set(results)])}`);
  });

  it("a core that exits during initialize leaves the old core serving, and the swap reports failed", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A);
    s.setRelease(releases.bad);
    const r = await s.front.swapCore();
    assert.strictEqual(r, "failed", "a core that dies at startup reports failed");
    const still = await s.call("which");
    assert.strictEqual(still.content[0].text, "A", "the old core keeps serving");
    assert.ok(!s.closed, "the agent-side transport survived the failed swap");
  });

  it("a changed tool list sends notifications/tools/list_changed", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A);
    const seen: string[] = [];
    s.agent.setOnNotification?.((n: { method: string }) => { seen.push(n.method); });
    // The agent client may not expose setOnNotification in older builds: fall
    // back to the transport level.
    if (!s.agent.setOnNotification) {
      const orig = s.agentSide.onmessage;
      s.agentSide.onmessage = (m: any) => { if (m?.method) seen.push(m.method); orig?.(m); };
    }
    s.setRelease(releases.extra); // which + which2 + slow: a different list
    const r = await s.front.swapCore();
    assert.strictEqual(r, "swapped");
    const two = await s.call("which2");
    assert.strictEqual(two.content[0].text, "extra-2", "the new tool is callable");
    await sleep(300);
    assert.ok(seen.includes("notifications/tools/list_changed"), `the notification was sent, got ${JSON.stringify(seen)}`);
    // An unchanged tool list sends none.
    seen.length = 0;
    s.setRelease(releases.extra);
    await s.front.swapCore();
    await sleep(300);
    assert.ok(!seen.includes("notifications/tools/list_changed"), "no notification for an unchanged list");
  });

  it("after the drain cap, an old core's remaining call gets an error telling the agent to retry", { timeout: 30000 }, async () => {
    const s = await startFront(releases.A, { drainMs: 400 });
    const slow = s.call("slow", { ms: 5000 });
    await sleep(100);
    s.setRelease(releases.B);
    await s.front.swapCore();
    await assert.rejects(slow, (e: unknown) => {
      const msg = String((e as Error)?.message ?? e);
      assert.match(msg, /retry/i, `the error tells the agent to retry, got: ${msg}`);
      return true;
    }, "the capped call rejects with a retry error");
    const fresh = await s.call("which");
    assert.strictEqual(fresh.content[0].text, "B", "the new core serves normally");
  });
});
