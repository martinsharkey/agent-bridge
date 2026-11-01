// #130: the shim registered its palette commands (#86) before the workspace
// branch, so in a configured workspace every doorbell's start() then threw
// "command 'agentBridge.checkForUpdates' already exists" and the worker seat
// never came up. VS Code's commands.registerCommand throws on a duplicate id;
// the fake here does the same, which the earlier shim tests' fakes did not.
// Fix: the shim registers its palette commands only on the idle paths, hands
// them back before attaching, and the doorbell skips an id that is already
// registered instead of throwing.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  async setConfiguration() {}
  async startNewTask({ text }: { text: string }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
}

/** The idle-watch fake from extension-idle-watch.test.ts, trimmed. */
class FakeWorkspace {
  folderEvent = new EventEmitter();
  folders: { uri: { fsPath: string } }[];
  watchers: any[] = [];
  constructor(folders: string[]) { this.folders = folders.map((p) => ({ uri: { fsPath: p } })); }
  get workspaceFolders() { return this.folders; }
  onDidChangeWorkspaceFolders(fn: () => void) { this.folderEvent.on("change", fn); return { dispose() {} }; }
  createFileSystemWatcher(pattern: any) {
    const ev = new EventEmitter();
    const w = {
      pattern,
      onDidCreate: (f: (u: any) => void) => { ev.on("create", f); return { dispose() {} }; },
      onDidChange: (f: (u: any) => void) => { ev.on("change", f); return { dispose() {} }; },
      onDidDelete: (f: (u: any) => void) => { ev.on("delete", f); return { dispose() {} }; },
      dispose() { ev.removeAllListeners(); },
      _fire: (kind: string, uri: any) => ev.emit(kind, uri),
    };
    this.watchers.push(w);
    return w;
  }
  fire(file: string) {
    const hit = this.watchers.find((w) => w.pattern?.pattern?.includes("init.json") && file.startsWith(w.pattern.base + path.sep));
    if (!hit) throw new Error(`no watcher covers ${file}`);
    hit._fire("create", { fsPath: file });
  }
}

function setup(folders: string[]) {
  const zoo = new FakeZoo();
  const workspace = new FakeWorkspace(folders);
  const infos: string[] = [];
  const lines: string[] = [];
  // VS Code's registry: a duplicate id throws, and dispose() frees the id.
  const commands = new Map<string, () => any>();
  class FakeRelativePattern { constructor(public base: string, public pattern: string) {} }
  const fakeVscode = {
    RelativePattern: FakeRelativePattern,
    window: {
      createOutputChannel: () => ({ appendLine: (l: string) => { lines.push(l); } }),
      showInformationMessage: (m: string) => { infos.push(m); },
      showWarningMessage: (m: string) => { lines.push(`WARN ${m}`); },
    },
    workspace,
    extensions: {
      getExtension: (id: string) =>
        id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
      all: [],
    },
    env: { appName: "Visual Studio Code" },
    commands: {
      registerCommand: (id: string, fn: () => any) => {
        if (commands.has(id)) throw new Error(`command '${id}' already exists`);
        commands.set(id, fn);
        return { dispose() { if (commands.get(id) === fn) commands.delete(id); } };
      },
    },
  };
  return { zoo, workspace, fakeVscode, commands, infos, lines };
}

const configure = (ws: string) => {
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
};

describe("#130: palette commands never stop the doorbell starting", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first (copies mailbox.mjs into extension/)");
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return current.fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => {
    Module._load = origLoad;
    if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
  });

  async function activate(folders: string[], pre?: (s: any) => void) {
    const s = setup(folders);
    current = s;
    pre?.(s);
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...s, ext, mb };
  }

  it("in a configured workspace the doorbell starts and the worker takes a request", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-130-cfg-"));
    configure(ws);
    const s = await activate([ws]);
    try {
      assert.ok(!s.lines.some((l: string) => /already exists/.test(l)), `no command clash:\n${s.lines.join("\n")}`);
      assert.ok(!s.lines.some((l: string) => /doorbell rollback/.test(l)), `no rollback:\n${s.lines.join("\n")}`);
      await until(() => s.mb.transcript(ws, 50).some((m: any) => m.subject === "bridge-up"));
      s.mb.sendMessage(ws, "claude", "zoo", "work after activation");
      await until(() => s.zoo.tasks.length === 1);
      assert.ok(s.commands.has("agentBridge.checkForUpdates"), "the doorbell registers Check for updates");
      assert.ok(s.commands.has("agentBridge.status"), "the doorbell registers Show status");
    } finally { s.ext.deactivate(); fs.rmSync(ws, { recursive: true, force: true }); }
  });

  it("in an idle window activation succeeds and the palette commands exist", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-130-idle-"));
    const s = await activate([ws]);
    try {
      assert.ok(s.lines.some((l: string) => /not configured in any workspace folder/.test(l)), "activation reports idle");
      assert.ok(s.commands.has("agentBridge.checkForUpdates"), "Check for updates works in an idle window (#86)");
      assert.ok(s.commands.has("agentBridge.status"), "Show status works in an idle window (#86)");
    } finally { s.ext.deactivate(); fs.rmSync(ws, { recursive: true, force: true }); }
  });

  it("an idle window that becomes configured attaches, and Show status is then the doorbell's", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-130-attach-"));
    const s = await activate([ws]);
    try {
      configure(ws);
      s.workspace.fire(path.join(ws, ".agent-bridge", "init.json"));
      await until(() => s.mb.transcript(ws, 50).some((m: any) => m.subject === "bridge-up"));
      s.mb.sendMessage(ws, "claude", "zoo", "work after attaching");
      await until(() => s.zoo.tasks.length === 1);
      s.infos.length = 0;
      await s.commands.get("agentBridge.status")?.();
      assert.ok(!s.infos.some((m: string) => /no workspace configured/.test(m)), `Show status reports the attached doorbell, got: ${s.infos.join(" | ")}`);
    } finally { s.ext.deactivate(); fs.rmSync(ws, { recursive: true, force: true }); }
  });

  it("the doorbell tolerates a command id that is already registered", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-130-tol-"));
    configure(ws);
    // Something else already holds an id the doorbell registers.
    const s = await activate([ws], (st) => { st.fakeVscode.commands.registerCommand("agentBridge.rollback", () => {}); });
    try {
      await until(() => s.mb.transcript(ws, 50).some((m: any) => m.subject === "bridge-up"));
      s.mb.sendMessage(ws, "claude", "zoo", "work despite a clash");
      await until(() => s.zoo.tasks.length === 1);
    } finally { s.ext.deactivate(); fs.rmSync(ws, { recursive: true, force: true }); }
  });
});
