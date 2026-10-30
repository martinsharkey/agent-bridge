// Host integration bundles (extension/integrations.js): install into a
// workspace, leave the owner's edits alone, RESPECT the owner's deletions
// (v0.6.6: never reinstall), append a mode entry, set a missing MCP timeout
// only. Also the shipped ibm-bob bundle is complete, and the listener
// delivery only ever starts the agent's loop.
//
// v0.6.6 (the owner's decisions of 2026-10-30): bundles are opt-in per
// workspace (.workspace-profile.json), a deletion stays deleted, nothing is
// written outside the workspace, and YAML is handled by the yaml package.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integ = require(path.join(root, "extension", "integrations.js"));
const bw = require(path.join(root, "extension", "bob-wake.js"));

// Scratch files under the repo's gitignored tmp/ (v0.6.6 brief).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function bundle() {
  const dir = scratch("integ-b");
  const b = path.join(dir, "example-host", "1.0");
  fs.mkdirSync(path.join(b, "assets"), { recursive: true });
  fs.writeFileSync(path.join(b, "assets", "skill.md"), "skill v1\n");
  fs.writeFileSync(path.join(b, "assets", "mode.yaml"), "- slug: example-mode\n  name: Example\n");
  fs.writeFileSync(path.join(b, "install.json"), JSON.stringify({
    files: [{ from: "assets/skill.md", to: ".host/skills/x/SKILL.md" }],
    modes: [{ slug: "example-mode", file: ".host/modes.yaml", entry: "assets/mode.yaml" }],
    mcpTimeout: { server: "agent-bridge", timeoutMs: 300000, configs: [".host/mcp.json"] },
  }));
  return { root: dir, dir: b };
}
const workspace = () => scratch("integ-ws");
const optIn = (ws: string) => fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
const results = (r: any) => Object.fromEntries(r.actions.map((a: any) => [a.item, a.result]));

describe("integrations: install bundle", () => {
  it("installs files, the mode and a missing timeout; a second run changes nothing", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".host", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node" } } }));
    const r1 = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.deepStrictEqual(results(r1), {
      ".host/skills/x/SKILL.md": "installed", ".host/modes.yaml#example-mode": "installed",
      ".host/mcp.json#timeout": "installed",
    });
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ws, ".host", "mcp.json"), "utf8")).mcpServers["agent-bridge"].timeout, 300000);
    const r2 = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(r2.changed.length, 0);
  });

  it("installs nothing without the workspace's opt-in (.workspace-profile.json)", () => {
    const b = bundle(); const ws = workspace();
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.deepStrictEqual(r.actions, []);
    assert.ok(!fs.existsSync(path.join(ws, ".host")));
  });

  it("never overwrites a file the owner edited, and a file the owner deleted stays deleted", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const f = path.join(ws, ".host/skills/x/SKILL.md");
    fs.writeFileSync(f, "owner's version\n");
    assert.strictEqual(results(integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }))[".host/skills/x/SKILL.md"], "owner-edited");
    assert.strictEqual(fs.readFileSync(f, "utf8"), "owner's version\n");
    fs.rmSync(f);
    assert.strictEqual(results(integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }))[".host/skills/x/SKILL.md"], "deleted");
    assert.ok(!fs.existsSync(f), "a file the owner deleted was reinstalled");
  });

  it("updates a file it wrote when the bundle changes", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    fs.writeFileSync(path.join(b.dir, "assets", "skill.md"), "skill v2\n");
    assert.strictEqual(results(integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }))[".host/skills/x/SKILL.md"], "updated");
  });

  it("appends the mode to an existing modes file at its indentation; a mode the owner removed stays removed", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    const modes = path.join(ws, ".host", "modes.yaml");
    fs.writeFileSync(modes, "customModes:\n  - slug: owner-mode\n    name: Owner\n");
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(fs.readFileSync(modes, "utf8"), "customModes:\n  - slug: owner-mode\n    name: Owner\n  - slug: example-mode\n    name: Example\n");
    // The owner removes the mode by hand: it is reported deleted, not re-added.
    fs.writeFileSync(modes, "customModes:\n  - slug: owner-mode\n    name: Owner\n");
    assert.strictEqual(results(integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }))[".host/modes.yaml#example-mode"], "deleted");
    assert.strictEqual(fs.readFileSync(modes, "utf8"), "customModes:\n  - slug: owner-mode\n    name: Owner\n");
  });

  it("leaves an explicit timeout the owner set", () => {
    const b = bundle(); const ws = workspace();
    optIn(ws);
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".host", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { timeout: 600000 } } }));
    assert.strictEqual(results(integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }))[".host/mcp.json#timeout"], "owner-edited");
  });

  it("picks the newest bundle not newer than the installed host", () => {
    const b = bundle();
    fs.mkdirSync(path.join(b.root, "example-host", "2.0"));
    fs.copyFileSync(path.join(b.dir, "install.json"), path.join(b.root, "example-host", "2.0", "install.json"));
    assert.strictEqual(integ.pickBundle(b.root, "example-host", "1.5.3"), b.dir);
    assert.strictEqual(integ.pickBundle(b.root, "example-host", "2.1.0"), path.join(b.root, "example-host", "2.0"));
    assert.strictEqual(integ.pickBundle(b.root, "nobody", "1.0"), null);
  });

  it("the shipped ibm-bob bundle is complete", () => {
    const dir = integ.pickBundle(path.join(root, "integrations"), "ibm-bob", "2.3.0-insider.3");
    assert.ok(dir, "no ibm-bob bundle");
    const m = JSON.parse(fs.readFileSync(path.join(dir, "install.json"), "utf8"));
    for (const f of m.files) assert.ok(fs.existsSync(path.join(dir, f.from)), f.from);
    for (const md of m.modes) assert.match(fs.readFileSync(path.join(dir, md.entry), "utf8"), new RegExp(`slug: ${md.slug}`));
  });
});

describe("bob-wake: listener delivery", () => {
  function listener(state: any, messages: any[] = []) {
    const calls: string[] = [];
    let t = 100_000;
    const bell = bw.makeBobDoorbell({
      api: { setChatContent: () => calls.push("set"), startTask: async (a: any) => { calls.push(`start:${a.mode}:${a.content}`); } },
      ws: "/ws", seat: "bob",
      mb: { readInbox: (_w: string, seat: string, o: any = {}) => messages.filter((m) => m.to === seat && (!o.filter || o.filter(m))) },
      log: () => {}, now: () => t,
      wake: { delivery: "listener", listenerMode: "agent-bridge", listenerPrompt: "Start listening.", quietMs: 1000, confirmMs: 5000 },
      youAre: () => "", instructions: () => "", readAgentState: () => state,
      focus: async () => {}, userIdleMs: async () => 1e9, notify: () => {},
    });
    return { bell, calls, advance: (ms: number) => (t += ms) };
  }

  it("starts the listener once when the agent is idle, never delivers a message", async () => {
    const h = listener({ state: "idle", lastLineAt: 0 }, [{ id: "m1", from: "claude", to: "bob", body: "x" }]);
    await h.bell.tick();
    assert.deepStrictEqual(h.calls, ["start:agent-bridge:Start listening."]);
  });

  it("does not restart while listening (busy), nor when idle with nothing waiting", async () => {
    const busy = listener({ state: "busy", lastLineAt: 0 });
    await busy.bell.tick();
    assert.deepStrictEqual(busy.calls, []);
    const h = listener({ state: "idle", lastLineAt: 0 });
    await h.bell.tick(); h.advance(10_000); await h.bell.tick();
    assert.strictEqual(h.calls.length, 1);
  });

  it("restarts a stopped listener when requests are waiting", async () => {
    const h = listener({ state: "idle", lastLineAt: 0 }, [{ id: "m1", from: "claude", to: "bob", body: "x" }]);
    await h.bell.tick(); h.advance(10_000); await h.bell.tick();
    assert.strictEqual(h.calls.length, 2);
  });
});
