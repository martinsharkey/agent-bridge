// #231: a wake message really starts an idle roo-family agent, through the
// shim's activate() with a fake editor and a fake Zoo Code.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import Module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { mkdtemp } from "./helpers/temp-dir.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const work: any = await import("../server/src/work.js");

class FakeZoo extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  async startNewTask({ text }: { text: string }) {
    this.tasks.push(text);
    this.stack = [`task-${this.tasks.length}`];
    queueMicrotask(() => this.emit("taskActive", this.stack[0]));
    return this.stack[0];
  }
  async sendMessage() {}
  getConfiguration() { return {}; }
  getCurrentTaskStack() { return this.stack; }
  async isTaskInHistory() { return false; }
  async getTaskHistoryItem() { return undefined; }
}

describe("#231: waking an idle agent through its doorbell", () => {
  it("an idle Zoo seat is given a task that tells it to claim", { timeout: 30000 }, async () => {
    const ws = mkdtemp("ab-wake-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["send"] } } }));
    const zoo = new FakeZoo();
    const fakeVscode = {
      window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
      workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
      extensions: {
        getExtension: (id: string) =>
          id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.93.1" } } : undefined,
        all: [],
      },
      env: { appName: "test" },
      commands: { registerCommand: () => ({ dispose() {} }) },
    };
    const M = Module as any;
    const origLoad = M._load;
    const savedHome = process.env.AGENT_BRIDGE_HOME;
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-wake-home-"), "bridge-home");
    M._load = function (req: string, ...rest: unknown[]) {
      return req === "vscode" ? fakeVscode : origLoad.call(this, req, ...rest);
    };
    let ext: any;
    try {
      ext = require(path.join(root, "extension", "extension.js"));
      await ext.activate({ subscriptions: [] });
      const mb: any = await import(pathToFileURL(path.join(root, "extension", "mailbox.mjs")).href);
      // The doorbell's heartbeat registers the seat.
      for (let i = 0; i < 100 && !mb.listAgents(ws).some((a: any) => a.name === "zoo"); i++) await new Promise((r) => setTimeout(r, 100));
      work.addWork(ws, "human", { id: "a", title: "do a" });
      assert.ok(work.wakeIdle(ws).includes("zoo"), "the idle seat is chosen");
      for (let i = 0; i < 100 && zoo.tasks.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(zoo.tasks.length, 1, "the doorbell started a task");
      assert.match(zoo.tasks[0], /work_claim/);
    } finally {
      ext?.deactivate();
      M._load = origLoad;
      if (savedHome === undefined) delete process.env.AGENT_BRIDGE_HOME; else process.env.AGENT_BRIDGE_HOME = savedHome;
    }
  });
});
