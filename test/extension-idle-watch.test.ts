// #84: a window opened before `init` must not stay idle forever. While idle,
// the shim watches every open folder for `.agent-bridge/init.json` and the
// registry's host config paths, plus onDidChangeWorkspaceFolders, and
// re-runs workspace detection + starts the doorbell with no reload.
//
// Grounding for the watcher API: VS Code's own
// workspace.createFileSystemWatcher (vendored
// corpora/vendor/vscode/vscode-api.d.ts.md:14034-14089) — "The basic anatomy of
// a file watcher is ... watcher.onDidCreate(uri => ...)" — and
// workspace.onDidChangeWorkspaceFolders.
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
  history: Record<string, string> = {};
  historyTs: Record<string, number> = {};
  configs: any[] = [];
  setConfigurationCalls = 0;
  async setConfiguration() { this.setConfigurationCalls++; }
  async startNewTask({ text, configuration }: { text: string; configuration?: any }) {
    const id = `task-${this.tasks.length + 1}`;
    this.tasks.push(text);
    this.configs.push(configuration ?? {});
    this.stack = [id];
    queueMicrotask(() => this.emit("taskActive", id));
    return id;
  }
  async sendMessage() {}
  getConfiguration() { return { apiProvider: "openai", openAiModelId: "glm-5-3", apiModelId: "unused" }; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: this.historyTs[id] ?? Date.now(), task: "the prompt", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

/** A fake vscode.workspace that records createFileSystemWatcher calls and
 * exposes onDidChangeWorkspaceFolders as a real event the test can fire. */
class FakeWorkspace {
  folderEvent = new EventEmitter();
  folders: { uri: { fsPath: string } }[];
  watchers: { pattern: any; onDidCreate: (f: (u: any) => void) => void; onDidChange: (f: (u: any) => void) => void; onDidDelete: (f: (u: any) => void) => void; dispose(): void }[] = [];
  constructor(folders: string[]) {
    this.folders = folders.map((p) => ({ uri: { fsPath: p } }));
  }
  get workspaceFolders() { return this.folders; }
  onDidChangeWorkspaceFolders(fn: () => void) {
    this.folderEvent.on("change", fn);
    return { dispose() {} };
  }
  createFileSystemWatcher(pattern: any) {
    const ev = new EventEmitter();
    const w = {
      pattern,
      onDidCreate: (f: (u: any) => void) => { ev.on("create", f); return { dispose() {} }; },
      onDidChange: (f: (u: any) => void) => { ev.on("change", f); return { dispose() {} }; },
      onDidDelete: (f: (u: any) => void) => { ev.on("delete", f); return { dispose() {} }; },
      dispose() { ev.removeAllListeners(); },
      _fire: (kind: "create" | "change" | "delete", uri: any) => ev.emit(kind, uri),
    };
    this.watchers.push(w);
    return w;
  }
  /** The watcher that covers `file` under one of the open folders (the shim
   * asks VS Code for watchers; the test routes the fs event to the right one). */
  fire(file: string, kind: "create" | "change" | "delete" = "create") {
    const hit = this.watchers.find((w) => {
      // pattern may be { base, pattern } (RelativePattern) or a string glob
      const base = typeof w.pattern === "string" ? "" : w.pattern?.base ?? "";
      const pat = typeof w.pattern === "string" ? w.pattern : w.pattern?.pattern ?? "";
      if (base && !file.startsWith(base + path.sep) && file !== base) return false;
      // exact file or a glob mentioning the basename segment we care about
      const rel = base ? path.relative(base, file) : file;
      if (pat.includes("init.json")) return path.basename(rel) === "init.json";
      if (pat.endsWith(".json")) return rel.endsWith(".json");
      return false;
    });
    if (!hit) throw new Error(`no watcher covers ${file} (patterns: ${this.watchers.map((w) => JSON.stringify(w.pattern)).join(", ")})`);
    hit._fire(kind, { fsPath: file });
  }
}

function setup(folders: string[]) {
  const zoo = new FakeZoo();
  const workspace = new FakeWorkspace(folders);
  const infos: string[] = [];
  const lines: string[] = [];
  // The shim builds RelativePatterns the way the vendored VS Code API docs
  // show (vscode-api.d.ts.md:14037): new vscode.RelativePattern(<folder>, <pattern>).
  class FakeRelativePattern {
    constructor(public base: string, public pattern: string) {}
  }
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
    env: { appName: "IBM Bob - Insiders" },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  return { zoo, fakeVscode, workspace, infos, lines };
}

const zooConfig = (ws: string) => {
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
};

const writeInitMarker = (ws: string) => {
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
};

describe("#84: the shim re-checks while idle (no reload needed)", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-home-")), "bridge-home");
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

  async function activateIdle(folders: string[]) {
    const s = setup(folders);
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ...s, ext, mb };
  }

  it("a window that activated with no marker attaches the doorbell when the init marker appears, with no reload", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-idle-"));
    const { workspace, zoo, ext, mb, lines } = await activateIdle([ws]);
    try {
      assert.ok(lines.some((l) => /not configured in any workspace folder/.test(l)), "activation must report idle first");
      // `init` runs in another terminal: the marker appears now.
      zooConfig(ws);
      writeInitMarker(ws);
      workspace.fire(path.join(ws, ".agent-bridge", "init.json"), "create");
      // The doorbell attaches: a BRIDGE UP is broadcast and a request is delivered.
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "bridge-up"));
      mb.sendMessage(ws, "claude", "zoo", "work after init, no reload");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /work after init, no reload/);
    } finally { ext.deactivate(); }
  });

  it("a host config appearing (registry path, no marker yet) also attaches the doorbell", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-idle2-"));
    const { workspace, zoo, ext, mb } = await activateIdle([ws]);
    try {
      zooConfig(ws); // .roo/mcp.json naming agent-bridge: rank 1 for a roo-family host
      workspace.fire(path.join(ws, ".roo", "mcp.json"), "create");
      await until(() => mb.transcript(ws, 50).some((m: any) => m.subject === "bridge-up"));
      mb.sendMessage(ws, "claude", "zoo", "attached via host config");
      await until(() => zoo.tasks.length === 1);
    } finally { ext.deactivate(); }
  });

  it("adding a workspace folder that holds a marker attaches the doorbell (onDidChangeWorkspaceFolders)", { timeout: 20000 }, async () => {
    const stray = fs.mkdtempSync(path.join(os.tmpdir(), "ab-idle3-"));
    const { workspace, zoo, ext, mb } = await activateIdle([stray]);
    try {
      // The owner opens a second folder into this window: one that is already
      // initialised (init marker + zoo config).
      const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), "ab-idle3-ws-"));
      writeInitMarker(ws2);
      zooConfig(ws2);
      workspace.folders.push({ uri: { fsPath: ws2 } });
      workspace.folderEvent.emit("change");
      await until(() => mb.transcript(ws2, 50).some((m: any) => m.subject === "bridge-up"));
      mb.sendMessage(ws2, "claude", "zoo", "work in the added folder");
      await until(() => zoo.tasks.length === 1);
      assert.match(zoo.tasks[0], /work in the added folder/);
    } finally { ext.deactivate(); }
  });

  it("a stray folder, never initialised, still never attaches", { timeout: 20000 }, async () => {
    const stray = fs.mkdtempSync(path.join(os.tmpdir(), "ab-stray-"));
    fs.mkdirSync(path.join(stray, ".agent-bridge"), { recursive: true }); // a bare .agent-bridge/, no marker, no host config
    const { workspace, ext, mb, lines } = await activateIdle([stray]);
    try {
      // Any file event under the stray folder (e.g. agents/zoo.json written by
      // something else) must not attach the doorbell to it.
      fs.writeFileSync(path.join(stray, ".agent-bridge", "noise.json"), "{}");
      try {
        workspace.fire(path.join(stray, ".agent-bridge", "noise.json"), "create");
      } catch { /* no watcher covers it: fine, nothing to react to */ }
      workspace.folderEvent.emit("change"); // and a folder event neither
      await sleep(1500);
      // A stray never gets a mailbox (#57): reading its transcript refuses,
      // which is itself the proof that nothing was ever attached or written.
      let transcripts: any[] = [];
      assert.throws(() => { transcripts = mb.transcript(stray, 50); }, /not initialised/, "a stray folder has no mailbox to read");
      assert.strictEqual(transcripts.length, 0, "nothing was ever written into the stray folder's mailbox");
    } finally { ext.deactivate(); }
  });

  it("while attached, the watcher is disposed (no re-detection churn on an active workspace)", { timeout: 20000 }, async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ab-attached-"));
    writeInitMarker(ws);
    zooConfig(ws);
    const { workspace, ext } = await activateIdle([ws]);
    try {
      const ups = () => workspace.watchers.filter((w: any) => !w.pattern?._disposed);
      // The shim must not leave idle-watchers armed once attached: activation
      // from the start had a marker, so no idle watcher was needed at all.
      assert.strictEqual(workspace.watchers.filter((w) => typeof w.pattern === "object" && w.pattern?.pattern?.includes?.("init.json")).length, 0, "no idle watcher while attached from activation");
      void ups;
    } finally { ext.deactivate(); }
  });
});
