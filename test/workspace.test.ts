// #57: in a multi-root window the bridge attached to the first folder holding
// any `.agent-bridge/`, so seats split across a stray mailbox and the real one;
// and any read or heartbeat could create such a stray. These tests pin the
// ranking, the init marker and the rule that nothing but `init` makes a mailbox.
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { seedRuntime } from "./helpers/seed-runtime.js";
import { sendMessage, heartbeat, discoverWorkspace } from "../server/src/mailbox.js";
import { chooseWorkspace, requireInitialised, writeInitMarker, initFile, isStray, shippedRegistry } from "../server/src/workspace.js";
import { checkMailboxes } from "../server/src/doctor.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(root, "server", "build", "index.js");
const CLI = path.join(root, "cli", "agent-bridge.mjs");
const tmp = (p: string) => mkdtemp(p);
const reg = shippedRegistry();
const zooConfig = (ws: string) => {
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [] } } }));
};
/** The stray seen in the field: a bare mailbox with a seat file, no marker, no host config. */
const strayMailbox = (ws: string) => {
  fs.mkdirSync(path.join(ws, ".agent-bridge", "agents"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "agents", "claude.json"), JSON.stringify({ name: "claude", lastSeen: new Date().toISOString(), pid: 1 }));
};

describe("#57 workspace ranking", () => {
  it("prefers the configured project folder over a stray mailbox listed first", () => {
    const parent = tmp("ab57-parent-");
    strayMailbox(parent);
    const project = path.join(parent, "project");
    fs.mkdirSync(project);
    zooConfig(project);
    const choice = chooseWorkspace([parent, project], () => reg, ["zoo"]);
    assert.strictEqual(choice.chosen, project);
    assert.deepStrictEqual(choice.strays, [parent]);
    assert.ok(isStray(parent, reg));
  });

  it("treats two folders configured for the same host as ambiguous and chooses neither", () => {
    const a = tmp("ab57-a-");
    const b = tmp("ab57-b-");
    zooConfig(a);
    zooConfig(b);
    const choice = chooseWorkspace([a, b], () => reg, ["zoo"]);
    assert.strictEqual(choice.chosen, undefined);
    assert.deepStrictEqual(choice.ambiguous, [a, b]);
  });

  it("ranks an init marker above another host's config", () => {
    const marked = tmp("ab57-m-");
    writeInitMarker(marked, { hosts: [], via: "init" });
    const other = tmp("ab57-o-");
    fs.writeFileSync(path.join(other, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": {} } }));
    assert.strictEqual(chooseWorkspace([other, marked], () => reg, ["zoo"]).chosen, marked);
  });

  it("walks up past a stray mailbox to the initialised folder", () => {
    const top = tmp("ab57-top-");
    zooConfig(top);
    fs.mkdirSync(path.join(top, ".agent-bridge"));
    const mid = path.join(top, "mid");
    strayMailbox(mid);
    const leaf = path.join(mid, "leaf");
    fs.mkdirSync(leaf, { recursive: true });
    assert.strictEqual(discoverWorkspace(leaf), top);
  });
});

describe("#57 no mailbox without init", () => {
  it("refuses a send or heartbeat in a folder that was never set up, and creates nothing", () => {
    const ws = tmp("ab57-none-");
    assert.throws(() => sendMessage(ws, "claude", "zoo", "hi"), /not initialised/);
    assert.throws(() => heartbeat(ws, "claude"), /not initialised/);
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge")), "no .agent-bridge was created");
  });

  it("refuses to write into a stray mailbox", () => {
    const ws = tmp("ab57-stray-");
    strayMailbox(ws);
    assert.throws(() => sendMessage(ws, "claude", "zoo", "hi"), /not initialised/);
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "messages")));
  });

  it("keeps a configured legacy mailbox working and gives it an init marker", () => {
    const ws = tmp("ab57-legacy-");
    zooConfig(ws);
    fs.mkdirSync(path.join(ws, ".agent-bridge"));
    sendMessage(ws, "claude", "zoo", "still works");
    const marker = JSON.parse(fs.readFileSync(initFile(ws), "utf8"));
    assert.strictEqual(marker.via, "legacy");
    assert.ok(marker.hosts.includes("zoo"), "every registry host sharing the config is recorded");
    assert.doesNotThrow(() => requireInitialised(ws));
  });

  it("`agent-bridge init` writes the init marker with the bridge version and hosts", () => {
    const ws = tmp("ab57-init-");
    seedRuntime(ws);
    execFileSync(process.execPath, [CLI, "init", ws, "--hosts", "zoo"]);
    const marker = JSON.parse(fs.readFileSync(initFile(ws), "utf8"));
    const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    assert.strictEqual(marker.via, "init");
    assert.strictEqual(marker.bridgeVersion, version);
    assert.deepStrictEqual(marker.hosts, ["zoo"]);
  });

  it("#84: init prints a plain line about windows already open (the shim re-checks while idle, no reload needed)", () => {
    const ws = tmp("ab84-init-");
    seedRuntime(ws);
    const out = execFileSync(process.execPath, [CLI, "init", ws, "--hosts", "zoo"], { encoding: "utf8" });
    // (b) of the issue: until the idle watch shipped, init had to tell the
    // owner to reload any window opened before init. Now the shim watches and
    // attaches by itself, so the line says no reload is needed — a plain line
    // either way, naming the windows that were open before init.
    assert.match(out, /already open in this folder attach automatically \(no window reload needed\)/, out);
  });

  it("the CLI says \"not initialised\" in one line, exits 1, and creates nothing", () => {
    const ws = tmp("ab57-cli-");
    const { AGENT_BRIDGE_NAME: _n, ...inherited } = process.env;
    let code = 0;
    let err = "";
    try {
      execFileSync(process.execPath, [CLI, "--workspace", ws, "send", "zoo", "hi"], { encoding: "utf8", stdio: "pipe", env: { ...inherited, AGENT_BRIDGE_NAME: "claude" } });
    } catch (e: any) {
      code = e.status;
      err = String(e.stderr ?? "");
    }
    assert.strictEqual(code, 1);
    assert.match(err, /not initialised/);
    assert.strictEqual(err.trim().split("\n").length, 1, `one line, no stack trace:\n${err}`);
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge")), "no .agent-bridge was created");
  });

  it("an MCP server started in an uninitialised folder creates no mailbox and says why", async () => {
    assert.ok(fs.existsSync(SERVER), "run `npm run setup` first");
    const ws = tmp("ab57-srv-");
    const { AGENT_BRIDGE_NAME: _n, CLAUDE_PROJECT_DIR: _p, ...inherited } = process.env;
    const proc = spawn(process.execPath, [SERVER, "--agent", "claude", "--workspace", ws], { env: { ...inherited, AGENT_BRIDGE_HOST_PROBE: "0" } }) as ChildProcessWithoutNullStreams;
    try {
      let buf = "";
      const replies = new Map<number, any>();
      proc.stdout.on("data", (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) { const m = JSON.parse(line); if (m.id) replies.set(m.id, m); }
        }
      });
      const rpc = async (id: number, method: string, params: unknown) => {
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        const t0 = Date.now();
        while (!replies.has(id)) { if (Date.now() - t0 > 8000) throw new Error(`no reply to ${method}`); await new Promise((r) => setTimeout(r, 25)); }
        return replies.get(id);
      };
      await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const r = await rpc(2, "tools/call", { name: "send", arguments: { to: "zoo", body: "hi" } });
      assert.strictEqual(r.result?.isError, true);
      assert.match(r.result.content[0].text, /not initialised/);
      assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge")), "no .agent-bridge was created");
    } finally {
      proc.kill();
    }
  });
});

describe("#57 doctor: mailboxes in one window", () => {
  it("WARNs and names a stray mailbox found through the parent's workspace file", () => {
    const parent = tmp("ab57-doc-");
    strayMailbox(parent);
    const project = path.join(parent, "project");
    fs.mkdirSync(project);
    zooConfig(project);
    fs.mkdirSync(path.join(project, ".agent-bridge"));
    fs.writeFileSync(path.join(parent, "team.code-workspace"), JSON.stringify({ folders: [{ path: "." }, { path: "project" }] }));
    const r = checkMailboxes(project, [project]);
    assert.strictEqual(r.status, "WARN");
    assert.ok(r.detail.includes(path.join(parent, ".agent-bridge")), r.detail);
  });

  it("FAILs when two folders in the window are configured for the same host", () => {
    const a = tmp("ab57-doca-");
    const b = tmp("ab57-docb-");
    zooConfig(a);
    zooConfig(b);
    const r = checkMailboxes(a, [a, b]);
    assert.strictEqual(r.status, "FAIL");
    assert.match(r.detail, /ambiguous/);
  });

  it("is OK with one initialised mailbox", () => {
    const ws = tmp("ab57-docok-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    assert.strictEqual(checkMailboxes(ws, [ws]).status, "OK");
  });
});

// --- the extension in a two-folder window ------------------------------------
const require = createRequire(import.meta.url);
const Module = require("node:module");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

class FakeZoo extends EventEmitter {
  stack: string[] = [];
  async startNewTask() { return "task-1"; }
  async sendMessage() {}
  getConfiguration() { return {}; }
  getCurrentTaskStack() { return this.stack; }
}

describe("#57 extension attaches to the right folder", () => {
  let origLoad: any;
  let fakeVscode: any;
  let ext: any;
  // The updater keeps its state next to its home; keep it in a temp folder, never the real one.
  const home = path.join(tmp("ab57-home-"), "bridge-home");
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = home;
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => {
    try { ext?.deactivate(); } catch {}
    Module._load = origLoad;
    if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
  });

  async function activate(folders: string[]) {
    const zoo = new FakeZoo();
    const lines: string[] = [];
    const warnings: string[] = [];
    fakeVscode = {
      window: {
        createOutputChannel: () => ({ appendLine: (s: string) => lines.push(s) }),
        showInformationMessage: () => {},
        showWarningMessage: (m: string) => { warnings.push(m); },
      },
      workspace: { workspaceFolders: folders.map((f) => ({ uri: { fsPath: f } })) },
      extensions: {
        getExtension: (id: string) => (id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code" } } : undefined),
        all: [],
      },
      env: { appName: "Test Editor" },
      commands: { registerCommand: () => ({ dispose() {} }) },
    };
    try { ext?.deactivate(); } catch {}
    delete require.cache[require.resolve(extPath)];
    ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return { lines, warnings };
  }

  it("attaches the doorbell to the configured project, not the stray parent listed first", async () => {
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    const parent = tmp("ab57-win-");
    strayMailbox(parent);
    const project = path.join(parent, "project");
    fs.mkdirSync(project);
    zooConfig(project);
    const { warnings } = await activate([parent, project]);
    const mb = await import(pathToFileURL(mailboxPath).href);
    assert.ok(mb.listAgents(project).some((a: any) => a.name === "zoo"), "zoo registered in the project mailbox");
    assert.ok(!fs.existsSync(path.join(parent, ".agent-bridge", "agents", "zoo.json")), "nothing written to the stray");
    assert.ok(!fs.existsSync(path.join(parent, ".agent-bridge", "messages")), "no messages folder in the stray");
    assert.ok(warnings.some((w) => w.includes(parent)), "the stray is reported to the owner");
  });

  it("still starts the updater in a window that attaches to nothing, and records why", async () => {
    const a = tmp("ab57-ua-");
    const b = tmp("ab57-ub-");
    zooConfig(a);
    zooConfig(b);
    await activate([a, b]);
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(home), `.${path.basename(home)}-update-state.json`), "utf8"));
    assert.strictEqual(state.status, "not-attached");
    assert.match(state.reason, /ambiguous/);
    assert.ok(!fs.existsSync(path.join(a, ".agent-bridge", "messages")) || fs.readdirSync(path.join(a, ".agent-bridge", "messages")).every((f) => !/update/.test(fs.readFileSync(path.join(a, ".agent-bridge", "messages", f), "utf8"))),
      "no update broadcast into a mailbox the window is not attached to");
  });

  it("attaches to nothing when two folders are configured for the same host, and says so", async () => {
    const a = tmp("ab57-wa-");
    const b = tmp("ab57-wb-");
    zooConfig(a);
    zooConfig(b);
    const { warnings } = await activate([a, b]);
    assert.ok(!fs.existsSync(path.join(a, ".agent-bridge", "agents", "zoo.json")), "no seat attached in the first folder");
    assert.ok(!fs.existsSync(path.join(b, ".agent-bridge", "agents", "zoo.json")), "no seat attached in the second folder");
    assert.ok(warnings.some((w) => /ambiguous/i.test(w) && w.includes(a) && w.includes(b)), "the owner is told which folders tie");
  });
});

