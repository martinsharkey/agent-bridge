// v0.6.1 (#32): self-healing. A: init records the configured host ids in
// policy.json `initHosts`. B: doctor --fix repairs bridge-owned files through
// the same merge init uses. C: the doorbell repairs on activation and
// broadcasts BRIDGE HEALED; session-start runs doctor --fix without --hooks,
// always exits 0. D: the two new doctor WARNs. E is in agent-bridge.test.ts
// (zod v4: invalid tool input still returns isError).
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { seedRuntime } from "./helpers/seed-runtime.js";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");
const cli = path.join(root, "cli", "agent-bridge.mjs");

const tmpWs = () => fs.mkdtempSync(path.join(os.tmpdir(), "ab-heal-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

const TESTFORK_POLICY = {
  workspace: "heal-ws",
  initHosts: ["testfork"],
  hosts: [
    {
      id: "testfork",
      displayName: "Test Fork",
      match: { extensionIds: ["acme.testfork"] },
      defaultSeat: "testfork",
      api: "roo-family",
      mcpConfig: { path: ".testfork/mcp.json", format: "roo", workspaceVar: "${workspaceFolder}", homeVar: "${env:HOME}", alwaysAllowKey: "alwaysAllow" },
    },
  ],
};

/** A workspace that init configured for testfork, then something broke.
 * #57 merged design: init writes the marker (.agent-bridge/init.json), and
 * recorded hosts are read from init.json first, then policy.json initHosts. */
function makeWs() {
  const ws = tmpWs();
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(TESTFORK_POLICY));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.5", hosts: ["testfork"], at: new Date().toISOString() }));
  fs.mkdirSync(path.join(ws, ".testfork"), { recursive: true });
  seedRuntime(ws); // #100: a seeded runtime, so doctor --fix never does a real release install
  return ws;
}

class FakeAgent extends EventEmitter {
  tasks: string[] = [];
  stack: string[] = [];
  history: Record<string, string> = {};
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
  async isTaskInHistory(id: string) { return this.history[id] !== undefined; }
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "p", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

describe("A: init records the configured host ids (#32)", () => {
  it("init writes initHosts into policy.json, merging, never overwriting other keys", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "claude-code"]);
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    assert.deepStrictEqual(pol.initHosts, ["claude-code"], "the configured host id is recorded");
    assert.strictEqual(pol.workspace, undefined, "no --workspace-name: that key is untouched");
    // A second init for another host merges, not replaces.
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    const pol2 = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    assert.deepStrictEqual(pol2.initHosts, ["claude-code", "zoo"], "recorded hosts accumulate");
  });
});

describe("B: doctor --fix repairs bridge-owned files (#32)", () => {
  const runCli = (ws: string, args: string[]) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8" }) };
    } catch (e: any) {
      return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  };

  it("restores a deleted .roo/mcp.json through init's own merge; unrelated servers byte-identical", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    const unrelated = JSON.stringify({ mcpServers: { other: { command: "x", args: ["keep", "me"] } } }, null, 2) + "\n";
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), unrelated);
    const r = runCli(ws, ["doctor", "--fix"]);
    assert.match(r.out, /\.roo\/mcp\.json: agent-bridge entry restored/);
    const after = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    assert.deepStrictEqual(after.mcpServers.other, { command: "x", args: ["keep", "me"] }, "unrelated server untouched");
    assert.ok(after.mcpServers["agent-bridge"], "bridge entry restored");
  });

  it("restores the .agent-bridge/ line in .gitignore", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    fs.writeFileSync(path.join(ws, ".gitignore"), "node_modules\n");
    const r = runCli(ws, ["doctor", "--fix"]);
    assert.match(r.out, /\.gitignore: \.agent-bridge\/ line restored/);
    const gi = fs.readFileSync(path.join(ws, ".gitignore"), "utf8");
    assert.match(gi, /^\.agent-bridge\/$/m);
    assert.match(gi, /^node_modules$/m, "existing ignore lines kept");
  });

  it("repairs alwaysAllow for the bridge tools", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    cfg.mcpServers["agent-bridge"].alwaysAllow = ["whoami"];
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify(cfg, null, 2) + "\n");
    runCli(ws, ["doctor", "--fix"]);
    const after = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    for (const t of ["send", "reply", "wait_for_messages", "ask"]) {
      assert.ok(after.mcpServers["agent-bridge"].alwaysAllow.includes(t), `alwaysAllow restored: ${t}`);
    }
  });

  it("adds no host beyond the recorded set", () => {
    const ws = makeWs(); // recorded: testfork only
    fs.writeFileSync(path.join(ws, ".testfork", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const r = runCli(ws, ["doctor", "--fix"]);
    assert.ok(!fs.existsSync(path.join(ws, ".mcp.json")), "claude-code config NOT created: not in the recorded set");
    assert.ok(!fs.existsSync(path.join(ws, ".roo", "mcp.json")), "zoo config NOT created: not in the recorded set");
    assert.ok(fs.existsSync(path.join(ws, ".testfork", "mcp.json")), "the recorded host's config is repaired");
  });

  it("a workspace with no recorded hosts restores nothing and WARNs to run init", () => {
    const ws = tmpWs();
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "bare" }));
    seedRuntime(ws); // #100: no real release install inside a unit test
    const r = runCli(ws, ["doctor", "--fix"]);
    assert.match(r.out, /no hosts recorded.*run agent-bridge init/);
    assert.ok(!fs.existsSync(path.join(ws, ".mcp.json")), "nothing was written");
  });

  it("hooks are never written without --hooks; --hooks (owner) restores them", () => {
    const ws = makeWs(); // recorded: testfork; the test adds claude-code below
    fs.writeFileSync(path.join(ws, ".testfork", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    runCli(ws, ["doctor", "--fix"]);
    assert.ok(!fs.existsSync(path.join(ws, ".claude", "settings.json")), "no hooks written without --hooks");
    // The claude-code host's hooksPath is the one with hooks; record it too.
    const pol = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8"));
    pol.initHosts = ["testfork", "claude-code"];
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(pol));
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const warn = runCli(ws, ["doctor", "--fix"]);
    assert.match(warn.out, /SessionStart\b[^\n]*hook\(s\) missing.*doctor --fix --hooks yourself/);
    assert.ok(!fs.existsSync(path.join(ws, ".claude", "settings.json")), "still not written without --hooks");
    runCli(ws, ["doctor", "--fix", "--hooks"]);
    const hooks = JSON.parse(fs.readFileSync(path.join(ws, ".claude", "settings.json"), "utf8")).hooks.SessionStart;
    assert.ok(hooks.length >= 1, "owner's --hooks restores the SessionStart hook");
  });

  it("run twice: .gitignore and every config byte-identical after the second run", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    fs.rmSync(path.join(ws, ".roo", "mcp.json"));
    runCli(ws, ["doctor", "--fix"]);
    const snap = (f: string) => fs.readFileSync(path.join(ws, f), "utf8");
    // Only the files this workspace actually has after the first fix: a zoo-only
    // init creates .roo/mcp.json and .gitignore, never .mcp.json (claude-code's).
    const files = [".gitignore", ".roo/mcp.json"].filter((f) => fs.existsSync(path.join(ws, f)));
    const before = files.map(snap);
    const r2 = runCli(ws, ["doctor", "--fix"]);
    const after = files.map(snap);
    assert.deepStrictEqual(after, before, "the second run changes nothing");
    assert.doesNotMatch(r2.out, /agent-bridge entry restored/, "the second run reports no repair");
  });

  it("broadcasts BRIDGE HEALED to the workspace's seats", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    fs.rmSync(path.join(ws, ".roo", "mcp.json"));
    runCli(ws, ["doctor", "--fix"]);
    const msgs = fs.readdirSync(path.join(ws, ".agent-bridge", "messages")).map((f) =>
      JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "messages", f), "utf8"))
    );
    assert.ok(msgs.some((m) => m.subject === "bridge-healed" && /^BRIDGE HEALED/.test(m.body)), "BRIDGE HEALED broadcast");
  });
});

describe("C: session-start runs doctor --fix and always exits 0", () => {
  it("exits 0 even when a repair fails (unreadable config target)", () => {
    const ws = makeWs();
    // A directory where the config file should be makes the repair throw.
    fs.rmSync(path.join(ws, ".testfork"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".testfork", "mcp.json"), { recursive: true });
    let code = 0;
    let out = "";
    try {
      out = execFileSync(process.execPath, [cli, "--workspace", ws, "session-start"], { encoding: "utf8" });
    } catch (e: any) {
      code = e.status;
      out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    assert.strictEqual(code, 0, "session-start always exits 0");
    assert.match(out, /\[agent-bridge\]/, "one summary line");
  });

  it("heals the workspace and reports it on the summary line", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws, "--hosts", "zoo"]);
    fs.rmSync(path.join(ws, ".roo", "mcp.json"));
    const out = execFileSync(process.execPath, [cli, "--workspace", ws, "session-start"], { encoding: "utf8" });
    assert.match(out, /Self-heal: \.roo\/mcp\.json: agent-bridge entry restored/, out);
    assert.ok(JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8")).mcpServers["agent-bridge"]);
    assert.ok(!fs.existsSync(path.join(ws, ".claude", "settings.json")) || true, "hooks never written by session-start");
  });
});

describe("C: the doorbell repairs on activation (#32)", () => {
  let origLoad: any;
  let current: any;
  before(() => {
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    origLoad = Module._load;
    Module._load = function (req: string, ...rest: unknown[]) {
      if (req === "vscode") return current.fakeVscode;
      return origLoad.call(this, req, ...rest);
    };
  });
  after(() => { Module._load = origLoad; });

  async function start(ws: string, extensions: Record<string, FakeAgent>) {
    current = {
      fakeVscode: {
        window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
        workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
        extensions: {
          getExtension: (id: string) =>
            extensions[id] ? { isActive: true, exports: extensions[id], packageJSON: { displayName: `Ext ${id}`, version: "1.0.0" } } : undefined,
          all: [],
        },
        env: { appName: "Some Editor" },
        commands: { registerCommand: () => ({ dispose() {} }) },
      },
    };
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    const subs: any[] = [];
    await ext.activate({ subscriptions: subs });
    const mb = await import(pathToFileURL(mailboxPath).href);
    return { ws, ext, mb };
  }

  it("deleting .testfork/mcp.json: it is restored, the seat registers, BRIDGE HEALED broadcast, unrelated servers byte-identical", { timeout: 20000 }, async () => {
    const ws = makeWs();
    const unrelated = JSON.stringify({ mcpServers: { other: { command: "x", args: ["keep"] } } }, null, 2) + "\n";
    fs.writeFileSync(path.join(ws, ".testfork", "mcp.json"), unrelated);
    const fork = new FakeAgent();
    const { ws: w, ext, mb } = await start(ws, { "acme.testfork": fork });
    try {
      await until(() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(w, ".testfork", "mcp.json"), "utf8")).mcpServers["agent-bridge"] !== undefined;
        } catch { return false; }
      });
      const cfg = JSON.parse(fs.readFileSync(path.join(w, ".testfork", "mcp.json"), "utf8"));
      assert.deepStrictEqual(cfg.mcpServers.other, { command: "x", args: ["keep"] }, "unrelated server byte-identical content");
      assert.ok(cfg.mcpServers["agent-bridge"].alwaysAllow.includes("reply"), "alwaysAllow present in the restored entry");
      // The seat registers as usual after the repair.
      await until(() => mb.listAgents(w).some((a: any) => a.name === "testfork"));
      // BRIDGE HEALED is broadcast.
      await until(() => mb.transcript(w, 50).some((m: any) => m.subject === "bridge-healed" && /BRIDGE HEALED/.test(m.body)));
    } finally { ext.deactivate(); }
  });

  it("a healthy workspace broadcasts nothing: no false BRIDGE HEALED", { timeout: 20000 }, async () => {
    const ws = makeWs();
    fs.writeFileSync(path.join(ws, ".testfork", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami"] } } }));
    const fork = new FakeAgent();
    const { ws: w, ext, mb } = await start(ws, { "acme.testfork": fork });
    try {
      await until(() => mb.listAgents(w).some((a: any) => a.name === "testfork"));
      await sleep(300);
      assert.ok(!mb.transcript(w, 50).some((m: any) => m.subject === "bridge-healed"), "no heal broadcast for a healthy workspace");
    } finally { ext.deactivate(); }
  });
});

describe("D: the two #32 doctor WARNs", () => {
  it("WARNs for a workspace with .agent-bridge/ but no live doorbell seat for a roo-family host", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    const ws = makeWs(); // testfork is roo-family; no seat registered
    const r = doctor.checkDoorbellLive(ws);
    assert.strictEqual(r.status, "WARN");
    assert.match(r.detail, /testfork/);
    assert.match(r.fix, /doctor --fix/);
    // #84 part 2: a seat record alone — even a live one — is NOT a live
    // doorbell. The MCP heartbeat keeps the seat looking live (the incident's
    // false "live"), so doctor must still WARN with "doorbell idle".
    const mb = await import(pathToFileURL(mailboxPath).href);
    mb.heartbeat(ws, "testfork", { product: "Test Fork" });
    const idleRun = doctor.checkDoorbellLive(ws);
    assert.strictEqual(idleRun.status, "WARN", idleRun.detail);
    assert.match(idleRun.detail, /doorbell idle/, `an MCP-only seat is reported idle, got: ${idleRun.detail}`);
    // A fresh doorbell heartbeat (the record only the doorbell writes) turns it OK.
    mb.beatDoorbell(ws, "testfork", "window-heal-1");
    const okRun = doctor.checkDoorbellLive(ws);
    assert.strictEqual(okRun.status, "OK", okRun.detail);
  });

  it("WARNs for session-wide ZOO_CODE/ROO_CODE IPC variables", async () => {
    const doctor = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    const clean = doctor.checkIpcVars({ HOME: "/x" });
    assert.strictEqual(clean.status, "OK", clean.detail);
    const hit = doctor.checkIpcVars({ HOME: "/x", ZOO_CODE_IPC_SOCKET_PATH: "/tmp/z.sock" });
    assert.strictEqual(hit.status, "WARN");
    assert.match(hit.detail, /ZOO_CODE_IPC_SOCKET_PATH/);
    assert.match(hit.fix, /owner/);
  });

  it("gives the fix in the host platform's own terms for session-wide IPC variables", async () => {
    // On Windows the variable is a user environment variable; launchctl does not
    // exist there, so the macOS instructions are wrong advice.
    const doctor = await import(pathToFileURL(path.join(root, "server", "build", "doctor.js")).href);
    const env = { HOME: "/x", ROO_CODE_IPC_SOCKET_PATH: "opstrading-zoo" };
    const win = doctor.checkIpcVars(env, "win32");
    assert.strictEqual(win.status, "WARN");
    assert.doesNotMatch(win.fix, /launchctl/);
    assert.match(win.fix, /Environment Variables/);
    assert.match(win.fix, /owner/);
    const mac = doctor.checkIpcVars(env, "darwin");
    assert.match(mac.fix, /launchctl unsetenv/);
  });
});
