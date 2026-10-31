// DEL-21 (design section 7): the extension auto-opens the Backlog.md board in
// the IDE's built-in browser on first install and whenever the workspace
// starts with the backlog MCP server configured. Injected fakes only, as
// bob-wake.test.ts does: no editor, no real server, no network.
//
// v0.6.6 (PR #68 review): the board CLI comes from the workspace's profile
// registry entry (never a fixed tools/backlog path), workspace code runs only
// in a trusted workspace, and the probe retries after the server starts.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const board = require(path.join(root, "extension", "board-auto-open.js"));

// Scratch files under the repo's gitignored tmp/ (v0.6.6 brief).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const workspace = () => scratch("bl-open");

/** A port probe that reports whether "our" board is listening. */
function fakeProbe(listening: boolean) {
  return {
    calls: [] as string[],
    async isBoardUp(url: string) { this.calls.push(`probe:${url}`); return listening; },
  };
}

function harness(over: any = {}) {
  const calls: string[] = [];
  const ws = over.ws ?? workspace();
  const state = new Map<string, any>();
  const h = board.makeBoardAutoOpen({
    ws,
    config: { get: (k: string, d: any) => (k in (over.settings ?? {}) ? over.settings[k] : d) },
    workspaceState: {
      get: (k: string) => state.get(k),
      update: (k: string, v: any) => state.set(k, v),
    },
    probe: over.probe ?? fakeProbe(over.listening ?? true),
    startServer: over.startServer ?? (async (cmd: string, args: string[]) => { calls.push(`start:${args.join(" ")}`); return { ok: true }; }),
    hasSimpleBrowser: over.hasSimpleBrowser ?? true,
    showInBrowser: over.showInBrowser ?? (async (url: string) => { calls.push(`show:${url}`); }),
    openExternal: over.openExternal ?? (async (url: string) => { calls.push(`external:${url}`); }),
    notify: (msg: string, action?: string) => { calls.push(`notify:${msg}${action ? `|${action}` : ""}`); },
    boardUrl: () => over.url ?? "http://127.0.0.1:6420/",
    backlogTool: over.backlogTool,
    isWorkspaceTrusted: over.isWorkspaceTrusted ?? (() => true),
    log: (s: string) => calls.push(`log:${s}`),
  });
  (h as any).calls = calls;
  return h;
}

/** A startable CLI inside the workspace's profile entry, as B2 declares it. */
function toolWorkspace(ws: string) {
  const tool = `boardtool-${Math.random().toString(36).slice(2, 8)}`;
  const cli = path.join(ws, tool, "node_modules", "backlog.md", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({
    workspace_tools: [{ id: "backlog.md", version: "1.55.3", path: tool }],
  }));
  return { tool, cli };
}

describe("board auto-open", () => {
  it("starts the pinned CLI when nothing listens, then shows the board once", async () => {
    let up = false;
    const ws = workspace();
    const { cli } = toolWorkspace(ws);
    const h = harness({
      ws,
      probe: { async isBoardUp() { return up; } },
      startServer: async (cmd: string, args: string[]) => { up = true; h.calls.push(`start:${args.join(" ")}`); return { ok: true }; },
      backlogTool: { id: "backlog.md", version: "1.55.3" },
    });
    await h.ensure();
    const start = h.calls.find((c) => c.startsWith("start:"));
    assert.ok(start, "server not started");
    // The CLI comes from the profile's registry entry, never a fixed path.
    assert.ok(!start.includes("tools/backlog/node_modules"), `used a fixed path: ${start}`);
    assert.ok(start.includes(cli), `not the profile entry's CLI: ${start}`);
    assert.ok(start.endsWith("browser --no-open --port 6420"), `wrong args: ${start}`);
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });

  it("does not start the server when the board already listens", async () => {
    const h = harness({ listening: true });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("start:")));
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });

  it("never duplicates a tab: a second ensure in the same window session shows nothing", async () => {
    const h = harness({ listening: true });
    await h.ensure();
    await h.ensure();
    await h.ensure();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });

  it("falls back to a notification with a link when simpleBrowser is missing", async () => {
    const h = harness({ listening: true, hasSimpleBrowser: false });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("show:")));
    assert.strictEqual(h.calls.filter((c) => c.startsWith("notify:")).length, 1);
    assert.ok(h.calls.some((c) => c.startsWith("notify:")));
  });

  it("never opens the external browser unasked", async () => {
    const h = harness({ listening: true, hasSimpleBrowser: false });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("external:")), "system browser opened unasked");
  });

  it("the autoOpen=false workspace setting switches opening off", async () => {
    const h = harness({ listening: true, settings: { "agentBridge.board.autoOpen": false } });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("show:")));
    assert.ok(!h.calls.some((c) => c.startsWith("notify:")));
  });

  it("the autoStart=false workspace setting switches starting off, but still shows if up", async () => {
    const h = harness({ listening: false, settings: { "agentBridge.board.autoStart": false } });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("start:")));
    assert.ok(!h.calls.some((c) => c.startsWith("show:")), "opened a board that is not running");
  });

  it("the manual open command always works, even with both settings off", async () => {
    const h = harness({ listening: true, settings: { "agentBridge.board.autoOpen": false, "agentBridge.board.autoStart": false } });
    await h.openNow();
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });

  it("does nothing when the workspace has no backlog config", async () => {
    const h = harness({ listening: false });
    // No backlog/config.yml in the temp workspace: nothing to open.
    await h.ensure({ mcpConfigured: false, firstInstall: false });
    assert.deepStrictEqual(h.calls.filter((c) => !c.startsWith("log:")), []);
  });

  it("runs on first install and on MCP-configured start", async () => {
    const h = harness({ listening: true });
    await h.ensure({ firstInstall: true, mcpConfigured: false });
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
    const h2 = harness({ listening: true });
    await h2.ensure({ firstInstall: false, mcpConfigured: true });
    assert.strictEqual(h2.calls.filter((c) => c.startsWith("show:")).length, 1);
    const h3 = harness({ listening: true });
    await h3.ensure({ firstInstall: false, mcpConfigured: false });
    assert.strictEqual(h3.calls.filter((c) => c.startsWith("show:")).length, 0);
  });
});
