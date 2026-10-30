// DEL-21 (design section 7): the extension auto-opens the Backlog.md board in
// the IDE's built-in browser on first install and whenever the workspace
// starts with the backlog MCP server configured. Injected fakes only, as
// bob-wake.test.ts does: no editor, no real server, no network.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const board = require(path.join(root, "extension", "board-auto-open.js"));

const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), "bl-open-"));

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
    log: (s: string) => calls.push(`log:${s}`),
  });
  (h as any).calls = calls;
  return h;
}

describe("board auto-open", () => {
  it("starts the pinned CLI when nothing listens, then shows the board once", async () => {
    let up = false;
    const h = harness({
      probe: { async isBoardUp() { return up; } },
      startServer: async () => { up = true; h.calls.push("start"); return { ok: true }; },
    });
    await h.ensure();
    assert.ok(h.calls.some((c) => c === "start"), "server not started");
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
