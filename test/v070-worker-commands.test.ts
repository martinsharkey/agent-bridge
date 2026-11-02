// #62 (brief v070-apply-worker-commands): the owner-approved worker-command
// rulebook rules/worker-commands.md (rev 8, sha256 56ec04b3…) becomes a
// machine-readable list, a per-workspace effective list, doctor refusal
// checks, and the doorbell's application through startNewTask configuration.
//
// Tests first (the brief): every one of these was written before the
// implementation and seen failing against it.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { loadApprovedCommands, effectiveCommands, refusedAllowEntry, RULEBOOK_SHA256 } from "../server/src/policy.js";
import { checkCommandPolicy } from "../server/src/doctor.js";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extPath = path.join(root, "extension", "extension.js");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

const tmp = (p: string) => mkdtemp(p);

// --- 1: the machine-readable list cannot drift from the approved rulebook ---

describe("#62 v070: rules/worker-commands.json matches the approved rulebook", () => {
  it("the rulebook's sha256 is still the approved 56ec04b3… (rev 8)", () => {
    const sha = createHash("sha256").update(fs.readFileSync(path.join(root, "rules", "worker-commands.md"))).digest("hex");
    assert.strictEqual(sha, RULEBOOK_SHA256, "the rulebook changed: the owner must re-approve before the JSON can be trusted");
  });

  it("records the rulebook sha and its own sha256, and that sha is correct", () => {
    const raw = fs.readFileSync(path.join(root, "rules", "worker-commands.json"), "utf8");
    const j = JSON.parse(raw);
    assert.strictEqual(j.rulebookSha256, RULEBOOK_SHA256);
    // own sha256: over the file with the sha256 line itself removed
    const body = raw.replace(/^[ \t]*"sha256":.*\n/m, "");
    const own = createHash("sha256").update(body).digest("hex");
    assert.strictEqual(j.sha256, own);
  });

  it("every entry appears verbatim in the rulebook", () => {
    const j = JSON.parse(fs.readFileSync(path.join(root, "rules", "worker-commands.json"), "utf8"));
    const text = fs.readFileSync(path.join(root, "rules", "worker-commands.md"), "utf8");
    for (const e of [...j.allow, ...j.deny]) {
      assert.ok(
        text.includes(e) || text.includes(`\`${e}\``) || text.includes(e.replace(/`/g, "")),
        `entry "${e}" is not in the approved rulebook`
      );
    }
  });

  it("leaves out gh reads (rulebook §3: managedRepos only, which a prefix cannot name) and denies curl and wget (§6)", () => {
    const j = JSON.parse(fs.readFileSync(path.join(root, "rules", "worker-commands.json"), "utf8"));
    for (const e of j.allow) assert.ok(!e.startsWith("gh "), `gh entry "${e}" must not be on the shared allow list`);
    for (const e of ["curl", "wget"]) assert.ok(j.deny.includes(e), `${e} must be on the shared deny list`);
  });

  it("leaves out the unguardable readers and the held items", () => {
    const j = JSON.parse(fs.readFileSync(path.join(root, "rules", "worker-commands.json"), "utf8"));
    for (const held of ["cat", "grep", "diff", "type", "findstr", "echo", "npm ci", "npm run setup"]) {
      assert.ok(!j.allow.includes(held), `"${held}" must not be on the shared allow list (matcher record §6)`);
    }
  });
});

// --- 2: the effective list ----------------------------------------------------

describe("#62 v070: the effective list per workspace", () => {
  const base = loadApprovedCommands(root);
  it("loads the approved list from the bridge install", () => {
    assert.ok(base.allow.length > 0);
    assert.ok(base.deny.includes("git push"));
    assert.ok(base.allow.includes("npm test"));
  });

  it("merges the workspace additions: deny entries are added together", () => {
    const eff = effectiveCommands(base, { allow: ["node scripts/x.js"], deny: ["terraform apply"] });
    assert.ok(eff.deny.includes("terraform apply"));
    assert.ok(eff.deny.includes("git push"));
    assert.ok(eff.allow.includes("node scripts/x.js"));
  });

  it("a workspace allow entry that begins word-by-word with a §2 entry is refused, except bare git/python/powershell/node", () => {
    assert.ok(refusedAllowEntry(base, "git push origin x"), "git push origin x is refused");
    assert.ok(refusedAllowEntry(base, "rm tmp/"), "rm tmp/ is refused");
    assert.strictEqual(refusedAllowEntry(base, "git grep"), null, "git grep passes");
    assert.strictEqual(refusedAllowEntry(base, "node scripts/x.js"), null, "node scripts/x.js passes");
    assert.strictEqual(refusedAllowEntry(base, "python3 -m pytest"), null, "python3 -m pytest does not begin with python word-by-word");
  });

  it("a workspace allow entry a §2 entry matches as a character prefix (Zoo's startsWith) is refused", () => {
    // Zoo's matcher compares characters: allow "rmx" would sit under the deny "rm".
    assert.ok(refusedAllowEntry(base, "rmx"), "rmx is refused as a character-prefix collision with the deny rm");
    assert.strictEqual(refusedAllowEntry(base, "node-x"), null, "node-x is not a character prefix of node");
  });
});

// --- 3: doctor FAILs a refused entry ------------------------------------------

describe("#62 v070: doctor refuses a policy with a refused workspace entry", () => {
  it("FAILs on git push origin x / rm tmp/; passes on git grep and node scripts/x.js", () => {
    const ws = tmp("ab-v070-doc-");
    fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workers: { commands: { allow: ["git push origin x"], deny: [] } } }));
    assert.strictEqual(checkCommandPolicy(ws).status, "FAIL");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workers: { commands: { allow: ["git grep", "node scripts/x.js"], deny: [] } } }));
    const okR = checkCommandPolicy(ws);
    assert.notStrictEqual(okR.status, "FAIL");
  });
});

// --- 4: the doorbell applies the effective list through startNewTask ----------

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
  async getTaskHistoryItem(id: string) { return this.history[id] !== undefined ? { ts: Date.now(), task: "p", lastResult: this.history[id], tokensIn: 0, tokensOut: 0 } : undefined; }
  say(taskId: string, say: string, text: string) { this.emit("message", { taskId, message: { type: "say", say, text } }); }
  ask(taskId: string, ask: string, text = "") { this.emit("message", { taskId, message: { type: "ask", ask, text } }); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(50);
  }
}

describe("#62 v070: the doorbell applies the effective list", () => {
  let origLoad: any;
  let current: any;
  const savedHome = process.env.AGENT_BRIDGE_HOME;
  before(() => {
    process.env.AGENT_BRIDGE_HOME = path.join(mkdtemp("ab-home-"), "bridge-home");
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

  function setup() {
    const ws = tmp("ab-ext-");
    fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send", "decide"] } } }));
    const zoo = new FakeZoo();
    const commands: Record<string, () => any> = {};
    const fakeVscode = {
      window: { createOutputChannel: () => ({ appendLine: () => {} }), showInformationMessage: () => {} },
      workspace: { workspaceFolders: [{ uri: { fsPath: ws } }] },
      extensions: {
        getExtension: (id: string) =>
          id === "zoocodeorganization.zoo-code" ? { isActive: true, exports: zoo, packageJSON: { displayName: "Zoo Code", version: "3.83.1" } } : undefined,
        all: [],
      },
      env: { appName: "IBM Bob - Insiders" },
      commands: { registerCommand: (id: string, fn: () => any) => { commands[id] = fn; return { dispose() {} }; } },
    };
    return { ws, zoo, fakeVscode, commands };
  }

  async function startPrepared(prepare: (s: any, mb: any) => void) {
    const s = setup();
    const mb = await import(pathToFileURL(mailboxPath).href);
    prepare(s, mb);
    current = s;
    delete require.cache[require.resolve(extPath)];
    const ext = require(extPath);
    await ext.activate({ subscriptions: [] });
    return { ...s, ext, mb };
  }

  const writePolicy = (ws: string, policy: any) =>
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify(policy));
  const finishTask = async (zoo: any, n: number) => {
    zoo.say(`task-${n}`, "completion_result", "done");
    zoo.ask(`task-${n}`, "completion_result");
    zoo.stack = [];
    zoo.emit("taskCompleted", `task-${n}`);
  };

  it("applies the shared list merged with the workspace additions, through startNewTask, never setConfiguration; one audit entry per application", async () => {
    const { ws, zoo, ext, mb } = await startPrepared((s) => {
      fs.mkdirSync(path.join(s.ws, ".agent-bridge"), { recursive: true });
      writePolicy(s.ws, { workers: { commands: { allow: ["node scripts/x.js"], deny: ["terraform apply"] } } });
    });
    try {
      mb.sendMessage(ws, "claude", "zoo", "first");
      await until(() => zoo.tasks.length === 1);
      const shared = loadApprovedCommands(root);
      const eff = effectiveCommands(shared, { allow: ["node scripts/x.js"], deny: ["terraform apply"] });
      assert.deepStrictEqual(zoo.configs[0], { allowedCommands: eff.allow, deniedCommands: eff.deny });
      assert.strictEqual(zoo.setConfigurationCalls, 0, "setConfiguration (which re-saves the provider profile) is never used");
      // announced through the owner channel (#55) and audited exactly once
      await until(() => mb.transcript(ws, 200).some((m: any) => m.subject === "command-policy"));
      const auditText = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8");
      const applied = auditText.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.event === "command-policy-applied");
      assert.strictEqual(applied.length, 1, "one audit entry per application");
      await finishTask(zoo, 1);
      // unchanged lists are not re-applied; a changed policy hash re-applies
      mb.sendMessage(ws, "claude", "zoo", "second");
      await until(() => zoo.tasks.length === 2);
      assert.deepStrictEqual(zoo.configs[1], {}, "unchanged lists are not re-applied");
      await finishTask(zoo, 2);
      writePolicy(ws, { workers: { commands: { allow: [], deny: [] } } });
      mb.sendMessage(ws, "claude", "zoo", "third");
      await until(() => zoo.tasks.length === 3);
      const shared2 = loadApprovedCommands(root);
      assert.deepStrictEqual(zoo.configs[2], { allowedCommands: shared2.allow, deniedCommands: shared2.deny }, "a changed policy hash re-applies the effective list");
    } finally { ext.deactivate(); }
  });

  it("no decide tool in the workspace's MCP config means nothing is applied", async () => {
    const { ws, zoo, ext, mb } = await startPrepared((s) => {
      fs.mkdirSync(path.join(s.ws, ".agent-bridge"), { recursive: true });
      // the config the test setup wrote: strip `decide` from alwaysAllow
      const cfgPath = path.join(s.ws, ".roo", "mcp.json");
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfg.mcpServers["agent-bridge"].alwaysAllow = ["whoami", "send"];
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      writePolicy(s.ws, { workers: { commands: { allow: ["node scripts/x.js"], deny: [] } } });
    });
    try {
      mb.sendMessage(ws, "claude", "zoo", "one");
      await until(() => zoo.tasks.length === 1);
      assert.deepStrictEqual(zoo.configs[0], {}, "without decide the lists are not applied (rulebook §1)");
    } finally { ext.deactivate(); }
  });
});
