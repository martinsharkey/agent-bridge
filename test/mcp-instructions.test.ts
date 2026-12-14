// What an agent is told on first contact (the MCP initialize `instructions`): it must
// cover the whole workflow, name only real tools, and stay true to this workspace.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { node, pairDirectly, workspace } from "./helpers/mesh.js";
import { BRIDGE_TOOLS } from "../server/src/hosts.js";
import { buildInstructions } from "../server/src/instructions.js";

// Pairing two workspaces needs the post-quantum keys of Node 24.7+; the instructions themselves do not.
const [nMajor, nMinor] = process.versions.node.split(".").map(Number);
const meshNode = nMajor > 24 || (nMajor === 24 && nMinor >= 7);

describe("MCP instructions", () => {
  it("cover identity, talking, listening, answering, control and other workspaces", () => {
    const text = buildInstructions(workspace("ab-instr-"));
    for (const must of ["whoami", "list_agents", "ask(", "send(", "read_inbox", "wait_for_messages", "forYou", "reply(", "cancel", "decide", "interrupt", "status", "note", "resume", "OTHER WORKSPACES"]) {
      assert.ok(text.includes(must), `the instructions mention ${must}`);
    }
  });

  it("only name tools that exist", () => {
    const ws = workspace("ab-instr-");
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "statuses: []\n");
    const text = buildInstructions(ws);
    // The board's own tools come from Backlog.md, so check them against its pinned tools/list.
    const backlog = new Set(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "backlog-md-1.55.3-tools-list.json"), "utf8")).tools);
    const named = new Set([...text.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((m) => m[1]));
    for (const n of named) assert.ok((BRIDGE_TOOLS as readonly string[]).includes(n) || backlog.has(n) || n === "attempt_completion", `${n} is a registered tool`);
    for (const t of ["whoami", "list_agents", "ask", "send", "reply", "read_inbox", "wait_for_messages", "cancel", "decide", "interrupt", "queue", "queue_drop", "queue_reorder", "reload", "update_check", "status", "note", "resume"]) {
      assert.ok((BRIDGE_TOOLS as readonly string[]).includes(t), `${t} is registered`);
    }
  });

  it("explain interrupt, the queue, needs, discover and when not to reply", () => {
    const text = buildInstructions(workspace("ab-instr-"));
    for (const must of ["INTERRUPT AND QUEUE", "interruptibleBy", "audited", "queue_drop", "queue_reorder", "needs", "git:push", "discover", "lookup_integration", "attempt_completion"]) {
      assert.ok(text.includes(must), `the instructions mention ${must}`);
    }
  });

  it("describe the board only where one is set up, and never tell an agent to run backlog init", () => {
    const ws = workspace("ab-instr-");
    assert.doesNotMatch(buildInstructions(ws), /THE BOARD/);
    fs.mkdirSync(path.join(ws, "backlog"), { recursive: true });
    fs.writeFileSync(path.join(ws, "backlog", "config.yml"), "statuses: []\n");
    const text = buildInstructions(ws);
    assert.match(text, /THE BOARD/);
    assert.match(text, /get_backlog_instructions/);
    assert.match(text, /do not run backlog init/);
    assert.match(text, /backlog task list/);
    assert.ok(text.length < 5500, "short enough for a host to put in front of the model, board included");
  });

  it("stay short enough for a host to put in front of the model", { skip: !meshNode }, () => {
    const peered = node("alpha");
    pairDirectly(peered, node("beta"));
    assert.ok(buildInstructions(peered.ws).length < 5500);
  });

  it("say no workspace is paired until one is, then name the peers", { skip: !meshNode }, () => {
    const a = node("alpha");
    const b = node("beta");
    assert.match(buildInstructions(a.ws), /none are paired/);
    pairDirectly(a, b);
    const text = buildInstructions(a.ws);
    assert.match(text, /This workspace is 'alpha' and is paired with 'beta'/);
    assert.match(text, /<alias>-<seat>/);
    assert.doesNotMatch(text, /none are paired/);
  });

  it("name the lead from policy and point at GUIDE.md only when it exists", () => {
    const ws = workspace("ab-instr-");
    assert.doesNotMatch(buildInstructions(ws), /GUIDE\.md|lead seat/);
    fs.writeFileSync(path.join(ws, ".agent-bridge", "GUIDE.md"), "# guide\n");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "w", lead: "claude" }));
    const text = buildInstructions(ws);
    assert.match(text, /The lead seat is claude\./);
    assert.match(text, /\.agent-bridge\/GUIDE\.md/);
  });

  it("never fail on a broken mesh config or policy", () => {
    const ws = workspace("ab-instr-");
    fs.mkdirSync(path.join(ws, ".agent-bridge", "mesh"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agent-bridge", "mesh", "config.json"), "{not json");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), "{not json");
    assert.doesNotThrow(() => buildInstructions(ws));
    assert.match(buildInstructions(ws), /OTHER WORKSPACES/);
  });
});
