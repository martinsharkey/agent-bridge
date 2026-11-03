// v0.6.6 Bob integration fixes (brief: docs/superpowers/briefs/v066-bob-integration-fixes.md,
// fixing PR #68 to the lead's review and the owner's two decisions of 2026-10-30):
// bundles are opt-in per workspace (.workspace-profile.json) with the owner's
// deletions respected and reported by doctor as WARN; the yaml npm package
// replaces the hand-written YAML parser in extension/integrations.js; nothing
// is read or written under the home folder; the MCP timeout stays inside its
// documented range; the board CLI is found through the registry entry pinned
// to 1.55.3, behind workspace trust, with a retried probe; the current-chat OS
// Return press is gone; the board-content guard is real; scratch files go to
// the repo's tmp/ and are cleaned up.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integ = require(path.join(root, "extension", "integrations.js"));
const bw = require(path.join(root, "extension", "bob-wake.js"));
const board = require(path.join(root, "extension", "board-auto-open.js"));

// Brief: "Tests write their scratch files under the repo's tmp/ and clean up."
// The repo's tmp/ is gitignored; each test makes a subfolder and removes it.
// Every folder made here is removed when the run ends (brief: clean up).
const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const workspace = () => scratch("v066-ws");
const results = (r: any) => Object.fromEntries(r.actions.map((a: any) => [a.item, a.result]));

/** A minimal bundle with files, modes, a configKeys entry and an mcpTimeout. */
function bundle(over: any = {}) {
  const dir = scratch("v066-b");
  const b = path.join(dir, "example-host", "1.0");
  fs.mkdirSync(path.join(b, "assets"), { recursive: true });
  fs.writeFileSync(path.join(b, "assets", "skill.md"), "skill v1\n");
  fs.writeFileSync(path.join(b, "assets", "mode.yaml"), "- slug: example-mode\n  name: Example\n");
  fs.writeFileSync(path.join(b, "config.template.yml"), [
    'statuses: ["Backlog", "To Do", "In Progress", "In Review", "Done"]',
    'labels: ["gate", "needs-approval"]',
    "definition_of_done:",
    '  - "Acceptance criteria have linked observed evidence."',
    '  - "An independent reviewer has checked the owned changes."',
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(b, "install.json"), JSON.stringify({
    files: [{ from: "assets/skill.md", to: ".host/skills/x/SKILL.md" }],
    modes: [{ slug: "example-mode", file: ".host/modes.yaml", entry: "assets/mode.yaml" }],
    configKeys: { file: "backlog/config.yml", template: "config.template.yml", keys: ["statuses", "labels", "definition_of_done"] },
    mcpTimeout: { server: "agent-bridge", timeoutMs: 300000, configs: [".host/mcp.json"] },
    ...over.manifest,
  }));
  return { root: dir, dir: b };
}

describe("v066: bundles are opt-in per workspace, deletes respected", () => {
  it("installs nothing unless .workspace-profile.json lists the bundle", () => {
    const b = bundle(); const ws = workspace();
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host", optIn: false });
    assert.deepStrictEqual(r.actions, [], "installed without opt-in");
    assert.ok(!fs.existsSync(path.join(ws, ".host")), "wrote files without opt-in");

    // The profile lists it: approval recorded once in the profile, then it installs.
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["backlog.md"], bundles: ["example-host"] }));
    const r2 = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.ok(r2.changed.length > 0, "did not install with opt-in");
    assert.ok(fs.existsSync(path.join(ws, ".host", "skills", "x", "SKILL.md")));
  });

  it("a file the owner deleted stays deleted: reported deleted, never reinstalled", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    fs.rmSync(path.join(ws, ".host", "skills", "x", "SKILL.md"));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(results(r)[".host/skills/x/SKILL.md"], "deleted");
    assert.ok(!fs.existsSync(path.join(ws, ".host", "skills", "x", "SKILL.md")), "reinstalled a file the owner deleted");
  });

  it("a mode the owner deleted stays deleted", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const modes = path.join(ws, ".host", "modes.yaml");
    // The owner removes the mode by hand: the file keeps only their own modes.
    fs.writeFileSync(modes, "customModes:\n  - slug: owner-mode\n    name: Owner\n");
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(results(r)[".host/modes.yaml#example-mode"], "deleted");
    assert.strictEqual(fs.readFileSync(modes, "utf8"), "customModes:\n  - slug: owner-mode\n    name: Owner\n");
  });

  it("a configKeys key the owner deleted is not forced back in", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const f = path.join(ws, "backlog", "config.yml");
    // The owner deletes the labels key from their config.
    fs.writeFileSync(f, 'project_name: "P"\nstatuses: ["Backlog", "To Do", "In Progress", "In Review", "Done"]\n');
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(results(r)["backlog/config.yml#labels"], "deleted");
    assert.ok(!/labels:/.test(fs.readFileSync(f, "utf8")), "labels forced back after the owner deleted it");
  });

  it("the shipped backlog-md bundle is opt-in through .workspace-profile.json workspace_tools", () => {
    const dir = integ.pickBundle(path.join(root, "integrations"), "backlog-md", "1.55.3");
    assert.ok(dir, "no backlog-md bundle");
    const ws = workspace();
    // No profile: nothing installs.
    const none = integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    assert.deepStrictEqual(none.actions, [], "backlog-md installed without the profile's opt-in");
    // The profile lists workspace_tools backlog.md: it installs.
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["backlog.md"] }));
    const some = integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    assert.ok(some.changed.length > 0);
  });
});

describe("v066: the yaml library replaces the hand-written parser", () => {
  it("integrations.js requires the yaml package and no longer exports a hand-rolled parser", () => {
    const src = fs.readFileSync(path.join(root, "extension", "integrations.js"), "utf8");
    assert.match(src, /require\(["']yaml["']\)/, "does not use the yaml package");
    assert.ok(!/function topBlocks|function parseInlineList|function blockFor/.test(src), "hand-written YAML parser still present");
    assert.ok(!integ._yaml, "the old _yaml test hooks are still exported");
  });

  it("configKeys merge keeps the owner's other keys and their order, via the library", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), 'project_name: "Example product"\ntask_prefix: "EX"\nstatuses: ["Todo", "Done"]\n');
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const text = fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8");
    assert.match(text, /project_name: "Example product"/);
    assert.match(text, /task_prefix: "EX"/);
    assert.strictEqual(results(r)["backlog/config.yml#statuses"], "owner-edited");
    assert.strictEqual(results(r)["backlog/config.yml#labels"], "installed");
    // The installed value parses back through the library with the right items.
    const YAML = require(path.join(root, "node_modules", "yaml"));
    const parsed = YAML.parse(text);
    assert.deepStrictEqual(parsed.statuses, ["Todo", "Done"]);
    assert.ok(parsed.labels.includes("needs-approval"));
    assert.deepStrictEqual(parsed.definition_of_done.length, 2);
  });

  it("a value containing '$&' survives a mode/config update (no String.replace mangling)", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    // The template gains a label containing "$&" — the update must write it intact.
    // (The test's own replace uses a function so ITS "$&" is literal too.)
    const t = path.join(b.dir, "config.template.yml");
    fs.writeFileSync(t, fs.readFileSync(t, "utf8").replace('"needs-approval"]', () => '"needs-approval", "a$&b"]'));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    assert.strictEqual(results(r)["backlog/config.yml#labels"], "updated");
    const YAML = require(path.join(root, "node_modules", "yaml"));
    assert.ok(YAML.parse(fs.readFileSync(path.join(ws, "backlog", "config.yml"), "utf8")).labels.includes("a$&b"), "'$&' was mangled");
  });

  it("a modes file with owner entries keeps them and appends at the same indentation", () => {
    const b = bundle(); const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    const modes = path.join(ws, ".host", "modes.yaml");
    fs.writeFileSync(modes, "customModes:\n  - slug: owner-mode\n    name: Owner\n");
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const YAML = require(path.join(root, "node_modules", "yaml"));
    const parsed = YAML.parse(fs.readFileSync(modes, "utf8"));
    assert.deepStrictEqual(parsed.customModes.map((m: any) => m.slug), ["owner-mode", "example-mode"]);
  });
});

describe("v066: workspace-only writes, MCP timeout range, JSON not reformatted", () => {
  it("no ~/ or absolute path in any manifest target is honoured, and nothing is expanded to the home folder", () => {
    const src = fs.readFileSync(path.join(root, "extension", "integrations.js"), "utf8");
    assert.ok(!/expand\(/.test(src), "integrations.js still expands ~/ paths");
    const b = bundle({ manifest: { mcpTimeout: { server: "agent-bridge", timeoutMs: 300000, configs: [".host/mcp.json", "/abs/mcp.json", "~/x/mcp.json"] } } });
    const ws = workspace(); const home = scratch("v066-home");
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".host", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node" } } }, null, 4));
    const r = integ.installBundle({ ws, bundleDir: b.dir, host: "example-host", home });
    const res = results(r);
    assert.strictEqual(res[".host/mcp.json#timeout"], "installed");
    assert.strictEqual(res["/abs/mcp.json#timeout"], "skipped");
    assert.strictEqual(res["~/x/mcp.json#timeout"], "skipped");
    assert.deepStrictEqual(fs.readdirSync(home), [], "something was written under the (fake) home folder");
  });

  it("writes .bob/mcp.json without reformatting the rest of the file", () => {
    const b = bundle();
    const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    fs.mkdirSync(path.join(ws, ".host"), { recursive: true });
    const before = [
      "{",
      '    "mcpServers": {',
      '        "other-server": {',
      '            "command": "npx",',
      '            "args": ["-y", "something"]',
      "        },",
      '        "agent-bridge": { "command": "node" }',
      "    }",
      "}",
      "",
    ].join("\n");
    JSON.parse(before); // the fixture itself must be valid JSON
    fs.writeFileSync(path.join(ws, ".host", "mcp.json"), before);
    integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" });
    const after = fs.readFileSync(path.join(ws, ".host", "mcp.json"), "utf8");
    assert.match(after, /"command": "npx",/, "the other server's formatting changed");
    assert.match(after, /"args": \["-y", "something"\]/, "the other server's args formatting changed");
    const cfg = JSON.parse(after);
    assert.strictEqual(cfg.mcpServers["agent-bridge"].timeout, 300000);
  });

  it("the shipped ibm-bob bundle's timeout is inside the documented 30 s to 5 min range", () => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "integrations", "ibm-bob", "2.3", "install.json"), "utf8"));
    const t = m.mcpTimeout.timeoutMs;
    assert.ok(t >= 30000 && t <= 300000, `timeout ${t} outside 30000..300000`);
    assert.deepStrictEqual(m.mcpTimeout.configs, [".bob/mcp.json"]);
  });
});

describe("v066: doctor reports a deleted bundle item as WARN", () => {
  it("a file the owner deleted shows in doctor's bundle check as WARN, not FAIL", async () => {
    const doctor = await import("../server/src/doctor.js");
    // A shipped bundle (backlog-md), opted in through the profile, then a
    // file the owner deletes: doctor reports it and reinstalls nothing.
    const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["backlog.md"] }));
    const dir = integ.pickBundle(path.join(root, "integrations"), "backlog-md", "1.55.3");
    assert.ok(dir);
    integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    const cfg = path.join(ws, "backlog", "config.yml");
    assert.ok(fs.existsSync(cfg), "config not installed");
    fs.rmSync(cfg);
    const check = doctor.checkBundles(ws, path.join(root, "extension"));
    assert.strictEqual(check.status, "WARN");
    assert.match(check.detail, /config\.yml/);
    assert.match(check.fix ?? "", /Restore or edit them yourself/i);
    // Nothing was reinstalled by the check.
    assert.ok(!fs.existsSync(cfg), "doctor reinstalled a deleted file");
  });

  it("a healthy install gives OK, and no profile gives OK too", async () => {
    const doctor = await import("../server/src/doctor.js");
    const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["backlog.md"] }));
    const dir = integ.pickBundle(path.join(root, "integrations"), "backlog-md", "1.55.3");
    integ.installBundle({ ws, bundleDir: dir, host: "backlog-md" });
    assert.strictEqual(doctor.checkBundles(ws, path.join(root, "extension")).status, "OK");
    const bare = workspace();
    assert.strictEqual(doctor.checkBundles(bare, path.join(root, "extension")).status, "OK");
  });
});

describe("v066: lookup_integration reads the bundles that ship with the extension", () => {
  it("resolves from the shipped integrations root, validates vendor and version, and sorts semantically", async () => {
    const index = await import("../server/src/lookup-integration.js");
    const shipped = path.join(root, "integrations");
    // Latest for a shipped vendor.
    const r = await index.lookupIntegration(shipped, "ibm-bob", undefined);
    assert.ok(r.content.includes("IBM Bob"), "content is not the ibm-bob README");
    assert.strictEqual(r.version, "2.3");
    // Semantic sort: 0.153 ranks below a hypothetical 0.99 only if older; here
    // pick the newest of a synthetic set.
    const dir = scratch("v066-look");
    for (const v of ["0.99", "0.153", "0.9", "1.0"]) {
      fs.mkdirSync(path.join(dir, "somehost", v), { recursive: true });
      fs.writeFileSync(path.join(dir, "somehost", v, "README.md"), `# somehost ${v}\n`);
    }
    const latest = await index.lookupIntegration(dir, "somehost", undefined);
    assert.strictEqual(latest.version, "1.0");
    // Version traversal is refused.
    await assert.rejects(async () => index.lookupIntegration(dir, "somehost", "../.."), /version/i);
    await assert.rejects(async () => index.lookupIntegration(dir, "somehost", "a/b"), /version/i);
    // An explicit valid version is honoured.
    const older = await index.lookupIntegration(dir, "somehost", "0.153");
    assert.strictEqual(older.version, "0.153");
    // An unknown vendor fails with the available list.
    await assert.rejects(async () => index.lookupIntegration(dir, "nobody", undefined), /nobody/);
  });
});

describe("v066: board auto-open — registry CLI, trust, retry", () => {
  function harness(over: any = {}) {
    const calls: string[] = [];
    const ws = over.ws ?? workspace();
    const state = new Map<string, any>();
    const h = board.makeBoardAutoOpen({
      ws,
      config: { get: (k: string, d: any) => (k in (over.settings ?? {}) ? over.settings[k] : d) },
      workspaceState: { get: (k: string) => state.get(k), update: (k: string, v: any) => state.set(k, v) },
      probe: over.probe ?? { async isBoardUp() { return over.listening ?? true; } },
      startServer: over.startServer ?? (async (cmd: string, args: string[]) => { calls.push(`start:${cmd}:${args.join(" ")}`); return { ok: true }; }),
      hasSimpleBrowser: over.hasSimpleBrowser ?? true,
      showInBrowser: async (url: string) => { calls.push(`show:${url}`); },
      openExternal: async (url: string) => { calls.push(`external:${url}`); },
      notify: (msg: string, action?: string) => { calls.push(`notify:${msg}`); },
      boardUrl: () => over.url ?? "http://127.0.0.1:6420/",
      backlogTool: over.backlogTool,
      isWorkspaceTrusted: over.isWorkspaceTrusted ?? (() => true),
      log: (s: string) => calls.push(`log:${s}`),
    });
    (h as any).calls = calls;
    return h;
  }

  it("starts the CLI from the workspace's profile registry entry, not a fixed path", async () => {
    const toolDir = scratch("v066-tool");
    const cli = path.join(toolDir, "node_modules", "backlog.md", "cli.js");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "");
    const ws = workspace();
    // The profile's documented shape (docs/workspace-structure.md B2):
    // { workspace_tools: [{ id, version, path }] }.
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({
      workspace_tools: [{ id: "backlog.md", version: "1.55.3", path: path.basename(toolDir) }],
    }));
    // The tool folder sits inside the workspace, as the profile's path declares.
    fs.cpSync(toolDir, path.join(ws, path.basename(toolDir)), { recursive: true });
    const h = harness({ ws, listening: false, backlogTool: { id: "backlog.md", version: "1.55.3" } });
    await h.ensure({ firstInstall: true, mcpConfigured: false });
    const start = h.calls.find((c) => c.startsWith("start:"));
    assert.ok(start, "server not started");
    assert.ok(!start.includes("tools/backlog/node_modules"), `used a fixed path: ${start}`);
    assert.ok(start.includes(path.join(path.basename(toolDir), "node_modules", "backlog.md", "cli.js")), `not the registry path: ${start}`);
  });

  it("requires workspace trust before running any workspace code", async () => {
    const h = harness({ listening: false, isWorkspaceTrusted: () => false });
    await h.ensure();
    assert.ok(!h.calls.some((c) => c.startsWith("start:")), "started workspace code in an untrusted workspace");
    assert.ok(!h.calls.some((c) => c.startsWith("show:")));
  });

  it("retries the probe after starting the server", async () => {
    // A startable CLI through the profile, so the post-spawn retry path runs.
    const toolDir = scratch("v066-tool2");
    const cli = path.join(toolDir, "node_modules", "backlog.md", "cli.js");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "");
    const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({
      workspace_tools: [{ id: "backlog.md", version: "1.55.3", path: path.basename(toolDir) }],
    }));
    fs.cpSync(toolDir, path.join(ws, path.basename(toolDir)), { recursive: true });
    let probes = 0;
    const h = harness({
      ws,
      probe: { async isBoardUp() { probes++; return probes > 3; } },
      startServer: async () => ({ ok: true }),
      backlogTool: { id: "backlog.md", version: "1.55.3" },
    });
    await h.ensure();
    assert.ok(probes >= 3, `probe ran only ${probes} times`);
    assert.strictEqual(h.calls.filter((c) => c.startsWith("show:")).length, 1);
  });
});

describe("v066: the current-chat OS Return press is removed", () => {
  it("bob-wake has no current-chat delivery and no key press", async () => {
    const src = fs.readFileSync(path.join(root, "extension", "bob-wake.js"), "utf8");
    assert.ok(!/current-chat/.test(src), "current-chat delivery still present");
    assert.ok(!/pressEnter/.test(src), "pressEnter still present");
  });

  it("a non-listener delivery falls back to new-task without touching the chat input", async () => {
    const calls: string[] = [];
    const bell = bw.makeBobDoorbell({
      api: { setChatContent: () => calls.push("set"), startTask: async (a: any) => { calls.push(`task:${a.mode}`); } },
      ws: "/ws", seat: "bob",
      mb: { readInbox: (_w: string, seat: string, o: any = {}) => o.filter ? [{ id: "m1", from: "claude", to: seat, body: "x" }].filter(o.filter) : [] },
      log: () => {}, now: () => 100_000,
      wake: { delivery: "new-task", fallback: "new-task", mode: "agent", quietMs: 1000, confirmMs: 5000 },
      youAre: () => "", instructions: () => "", readAgentState: () => ({ state: "idle", lastLineAt: 0 }),
      focus: async () => {}, userIdleMs: async () => 1e9, notify: () => {},
    });
    await bell.tick();
    assert.deepStrictEqual(calls, ["task:agent"]);
  });
});

describe("v066: the board-content guard is real", () => {
  it("a bundle listing board content as documents is refused", () => {
    const b = bundle({ manifest: { documents: [{ from: "assets/skill.md", to: "backlog/tasks/t-1.md" }] } });
    const ws = workspace();
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ bundles: ["example-host"] }));
    assert.throws(() => integ.installBundle({ ws, bundleDir: b.dir, host: "example-host" }), /board content/);
  });
});

describe("v066: registry codex hooksPath is workspace-relative", () => {
  it("every hooksPath in the shipped registry is workspace-relative (no ~ or absolute)", async () => {
    const hosts = await import("../server/src/hosts.js");
    const reg = hosts.loadRegistry(root);
    for (const h of reg.hosts) {
      if (h.hooksPath) {
        assert.ok(!h.hooksPath.startsWith("~") && !h.hooksPath.startsWith("/"), `${h.id}: hooksPath ${h.hooksPath} is not workspace-relative`);
      }
    }
    const codex = reg.hosts.find((h: any) => h.id === "codex");
    assert.ok(!codex!.hooksPath?.includes("~"), "codex hooksPath still points into the home folder");
  });
});

describe("v066: setup copies the yaml dependency with the extension", () => {
  it("the extension's bundled dependencies list includes the exact yaml version", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "extension", "package.json"), "utf8"));
    assert.strictEqual(pkg.dependencies?.yaml, "2.9.1", "extension does not bundle yaml 2.9.1");
  });
});
