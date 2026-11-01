// v0.7.0 Task 12 (#31): the front end's swap triggers, failure reporting and
// the config migration to front.js.
//
// - A version bump in the workspace runtime triggers EXACTLY ONE swap (the
//   poll re-reads the newest release, and a settled swap does not re-fire).
// - A failed swap broadcasts UPDATE FAILED through the mailbox, records its
//   state for doctor, and doctor shows it as a WARN.
// - `init` / `doctor --fix` (the self-heal) point MCP entries at front.js
//   (never index.js), and the rewrite is idempotent.
// - A front version that differs from the installed runtime's version is a
//   doctor WARN; matching versions are OK.
//
// Grounding: the front's swap semantics are Task 11's (front.ts); the mailbox
// broadcast and inbox are server/src/mailbox.ts sendMessage/readInbox; the
// self-heal repair is doctor.ts runDoctorFix driven by cli/agent-bridge.mjs
// runFix, the same path migrate-home.test.ts exercises.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const SDK = (p: string) => path.join(root, "server", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p);
const pathToFile = (p: string) => `file://${p.split(path.sep).join("/")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake core release (as front.test.ts), installed as a workspace runtime. */
function installRelease(ws: string, version: string, opts: { exitOnStart?: boolean } = {}): string {
  const dir = path.join(ws, ".agent-bridge", "runtime", version);
  const script = path.join(dir, "server", "build", "index.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ name: "fake-core", version, type: "module", main: "build/index.js" }) + "\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "agent-bridge", version }) + "\n");
  if (opts.exitOnStart) {
    fs.writeFileSync(script, "process.exit(3);\n");
  } else {
    fs.writeFileSync(
      script,
      [
        `import { McpServer } from ${JSON.stringify(pathToFile(SDK("server/mcp.js")))}`,
        `import { StdioServerTransport } from ${JSON.stringify(pathToFile(SDK("server/stdio.js")))}`,
        `const RELEASE = ${JSON.stringify(version)};`,
        `const server = new McpServer({ name: "core-" + RELEASE, version: "1.0.0" });`,
        `server.registerTool("which", { description: "which core serves this", inputSchema: {} }, async () => ({ content: [{ type: "text", text: RELEASE }] }));`,
        `await server.connect(new StdioServerTransport());`,
      ].join("\n"),
    );
  }
  return dir;
}

describe("v0.7.0 Task 12: swap triggers, failure reporting and the front.js migration", () => {
  it("a version bump in the workspace runtime triggers exactly one swap", { timeout: 60000 }, async () => {
    const { startFront, newestRuntimeRelease } = await import("../server/src/front.js");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-trig-"));
    installRelease(ws, "0.7.0");
    const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
    let swaps = 0;
    const front = await startFront({
      releaseDir: () => newestRuntimeRelease(ws)!,
      drainMs: 8000,
      transport: frontSide,
      coreArgs: [],
      ws,
      pollMs: 100,
      onSwap: (r) => { if (r === "swapped") swaps++; },
    });
    try {
      const agent = new Client({ name: "test-agent", version: "1.0.0" });
      await agent.connect(agentSide);
      const before = await agent.callTool({ name: "which", arguments: {} });
      assert.strictEqual(before.content[0].text, "0.7.0", "served by the 0.7.0 core first");
      // The bump: a newer release appears in the runtime.
      installRelease(ws, "0.7.1");
      // Wait for the swap by polling, not a fixed sleep: under a full Windows run
      // a new core takes well over 700 ms to start (#100). Then let several more
      // poll intervals pass, so a re-firing swap would show in the count.
      let after: any;
      const t0 = Date.now();
      do {
        after = await agent.callTool({ name: "which", arguments: {} });
        if (after.content[0].text === "0.7.1") break;
        await sleep(100);
      } while (Date.now() - t0 < 30000);
      assert.strictEqual(after.content[0].text, "0.7.1", "new requests hit the new core");
      await sleep(700);
      assert.strictEqual(swaps, 1, `exactly one swap, got ${swaps}`);
      // The state file records the successful swap for doctor.
      const state = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "front-state.json"), "utf8"));
      assert.strictEqual(state.result, "OK");
      assert.strictEqual(state.version, "0.7.1");
      await agent.close();
    } finally {
      await front.stop();
    }
  });

  it("a failed swap broadcasts UPDATE FAILED, records state, and doctor shows it", { timeout: 60000 }, async () => {
    const { startFront, newestRuntimeRelease } = await import("../server/src/front.js");
    const { checkFront } = await import("../server/src/doctor.js");
    const mb = await import("../server/src/mailbox.js");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-fail-"));
    installRelease(ws, "0.7.0");
    // The mailbox requires an initialised workspace (init marker) before any
    // send or read; the front's broadcast skips silently without one.
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.0", hosts: [], at: new Date().toISOString(), via: "init" }));
    const [agentSide, frontSide] = InMemoryTransport.createLinkedPair();
    const front = await startFront({
      releaseDir: () => newestRuntimeRelease(ws)!,
      drainMs: 8000,
      transport: frontSide,
      coreArgs: [],
      ws,
      pollMs: 100,
    });
    try {
      const agent = new Client({ name: "test-agent", version: "1.0.0" });
      await agent.connect(agentSide);
      installRelease(ws, "0.7.1", { exitOnStart: true }); // a core that dies at spawn
      await sleep(700);
      // The agent-side transport survived and the old core keeps serving.
      const still = await agent.callTool({ name: "which", arguments: {} });
      assert.strictEqual(still.content[0].text, "0.7.0", "the old core keeps serving");
      // UPDATE FAILED was broadcast through the mailbox. A broadcast is never
      // delivered to its own sender, so read it from another seat's inbox.
      const inbox = mb.readInbox(ws, "worker");
      const failed = inbox.filter((m) => /UPDATE FAILED/.test(m.body));
      assert.ok(failed.length >= 1, `an UPDATE FAILED broadcast exists, got ${JSON.stringify(inbox.map((m) => m.body))}`);
      // The state file records the failure; doctor shows it.
      const state = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "front-state.json"), "utf8"));
      assert.strictEqual(state.result, "WARN");
      const check = checkFront(ws, "0.7.0");
      assert.strictEqual(check.status, "WARN", JSON.stringify(check));
      assert.match(check.detail, /front/i);
      await agent.close();
    } finally {
      await front.stop();
    }
  });

  it("doctor --fix rewrites a pre-0.7 entry to front.js and is idempotent", () => {
    // #102: the workspace's runtime installs from a release tag on the origin
    // (never a copy of the retired home install), and the fix rewrites a
    // config that still points at the core's index.js to the front.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-mig-home-"));
    const origin = (() => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-mig-origin-"));
      const origin = path.join(base, "origin.git");
      const work = path.join(base, "work");
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { cwd: base });
      execFileSync("git", ["clone", "-q", origin, work], { cwd: base });
      fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.7.0", scripts: { setup: "node -e 0", test: "node -e 0" } }));
      fs.mkdirSync(path.join(work, "server", "build"), { recursive: true });
      fs.mkdirSync(path.join(work, "cli"), { recursive: true });
      fs.writeFileSync(path.join(work, "server", "build", "index.js"), "// core");
      fs.writeFileSync(path.join(work, "server", "build", "front.js"), "// front");
      fs.writeFileSync(path.join(work, "cli", "agent-bridge.mjs"), "// cli");
      execFileSync("git", ["add", "-A"], { cwd: work });
      execFileSync("git", ["commit", "-qm", "release 0.7.0"], { cwd: work });
      execFileSync("git", ["tag", "v0.7.0"], { cwd: work });
      execFileSync("git", ["push", "-q", "--tags", "origin", "HEAD:main"], { cwd: work });
      return origin;
    })();
    const bridge = path.join(home, ".agent-bridge");
    fs.mkdirSync(bridge, { recursive: true });
    fs.writeFileSync(path.join(bridge, "package.json"), JSON.stringify({ name: "agent-bridge", version: "0.6.9" }));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-mig-ws-"));
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.9", hosts: ["claude-code", "zoo"], at: new Date().toISOString(), via: "init" }));
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "mig", initHosts: ["claude-code", "zoo"] }));
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [`${bridge}/server/build/index.js`] } } }, null, 2) + "\n");
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_BRIDGE_ORIGIN: origin } as Record<string, string>;
    delete env.VSCODE_EXTENSIONS_DIR;
    const run = (args: string[]) => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8", env }) };
      } catch (e: any) {
        return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
    };
    const first = run(["doctor", "--fix"]);
    assert.strictEqual(first.code, 0, first.out);
    const entry = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8")).mcpServers["agent-bridge"];
    assert.match(entry.args[0], /\/server\/build\/front\.js$/, `the entry points at front.js, got ${entry.args[0]}`);
    assert.match(entry.args[0], /\.agent-bridge\/runtime\/0\.7\.0\//, "the entry points into the workspace runtime");
    assert.ok(!entry.args[0].includes(home), `no home path left: ${entry.args[0]}`);
    // Idempotent: the second fix changes nothing.
    const before = fs.readFileSync(path.join(ws, ".mcp.json"), "utf8");
    const second = run(["doctor", "--fix"]);
    assert.strictEqual(second.code, 0, second.out);
    assert.strictEqual(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"), before, "the second fix rewrote nothing");
    // The resolved script exists, so doctor's mcp-configs check passes.
    const d = run(["doctor", "--json"]);
    const report = JSON.parse(d.out);
    const mcp = (report.checks ?? []).find((c: any) => c.name === "mcp-configs");
    assert.strictEqual(mcp.status, "OK", JSON.stringify(mcp));
  });

  it("a front version mismatch is a doctor WARN; matching versions are OK", async () => {
    const { checkFront } = await import("../server/src/doctor.js");
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-front-ver-"));
    installRelease(ws, "0.7.0");
    const mismatch = checkFront(ws, "0.6.9");
    assert.strictEqual(mismatch.status, "WARN", JSON.stringify(mismatch));
    assert.match(mismatch.detail, /0\.6\.9.*0\.7\.0|0\.7\.0.*0\.6\.9/, `the detail names both versions: ${mismatch.detail}`);
    const match = checkFront(ws, "0.7.0");
    assert.strictEqual(match.status, "OK", JSON.stringify(match));
  });
});
