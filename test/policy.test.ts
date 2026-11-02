// Workspace policy (F7a policy-driven doorbell, F20 handles) — v0.6.0 part B.
// Direct imports of the pure functions plus CLI-level init tests.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import {
  loadPolicy,
  policyFile,
  handleFor,
  refusedNeed,
  workerInstructions,
  validatePolicy,
  DEFAULT_INSTRUCTIONS,
} from "../server/src/policy.js";
import { sendMessage, readInbox, listAgents, auditFile } from "../server/src/mailbox.js";

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
const tmpWs = () => (() => { const ws = mkdtemp("ab-policy-"); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); return ws; })();
import { seedRuntime } from "./helpers/seed-runtime.js";
const writePolicy = (ws: string, p: unknown) => {
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(policyFile(ws), JSON.stringify(p, null, 2));
};
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli/agent-bridge.mjs");

it("the default instruction follows the owner's rules: no blanket git ban (owner, 26 Oct 2026)", () => {
  // #95: it also points at the generated GUIDE (the workspace's tools, the
  // rules, the ADLC process).
  assert.strictEqual(DEFAULT_INSTRUCTIONS, "Plain commands only where your host asks for approval on compound commands. Work on your own branch or worktree, never main: you may commit as yourself; push, merge, tag and history rewrites are for the lead. Read .agent-bridge/GUIDE.md first: this workspace's tools (the backlog board), the rules and the ADLC process.");
  assert.doesNotMatch(DEFAULT_INSTRUCTIONS, /Do not run git/);
});

describe("workspace policy file (F7a/F20)", () => {
  it("a missing policy file means today's behaviour exactly: default preamble, no handles", () => {
    const ws = tmpWs();
    const pr = loadPolicy(ws);
    assert.strictEqual(pr.present, false);
    assert.strictEqual(workerInstructions(pr.policy, "zoo"), DEFAULT_INSTRUCTIONS);
    assert.strictEqual(handleFor(pr.policy, "zoo"), undefined);
  });

  it("loads a valid policy with workspace, owner, handles, workers and lead", () => {
    const ws = tmpWs();
    writePolicy(ws, {
      workspace: "agenticsquadtemplate",
      owner: "Martin Sharkey",
      handles: { claude: "bob-briefcase", zoo: "bob-briefcase/zoo" },
      workers: { git: "commit-only", shell: "plain-only" },
      lead: "claude",
    });
    const pr = loadPolicy(ws);
    assert.strictEqual(pr.error, undefined);
    assert.strictEqual(pr.policy?.workspace, "agenticsquadtemplate");
    assert.strictEqual(handleFor(pr.policy, "zoo"), "bob-briefcase/zoo");
    assert.strictEqual(pr.policy?.workers?.git, "commit-only");
    assert.strictEqual(pr.policy?.workers?.shell, "plain-only");
    assert.strictEqual(pr.policy?.lead, "claude");
    assert.strictEqual(pr.policy?.owner, "Martin Sharkey");
  });

  it("an invalid policy keeps today's behaviour and reports a clear error", () => {
    const ws = tmpWs();
    writePolicy(ws, { workers: { git: "sometimes" } });
    const bad = loadPolicy(ws);
    assert.strictEqual(bad.present, true);
    assert.match(bad.error!, /workers\.git must be one of/);
    assert.strictEqual(workerInstructions(bad.policy, "zoo"), DEFAULT_INSTRUCTIONS);
    writePolicy(ws, { handles: { claude: "x", zoo: "x" } });
    assert.match(loadPolicy(ws).error!, /duplicate handle "x"/);
    writePolicy(ws, "not an object");
    assert.match(loadPolicy(ws).error!, /must be a JSON object/);
    writePolicy(ws, { workspace: 42 });
    assert.match(loadPolicy(ws).error!, /workspace must be a non-empty string/);
    writePolicy(ws, { workers: { shell: "fancy" } });
    assert.match(loadPolicy(ws).error!, /workers\.shell must be one of/);
    assert.throws(() => validatePolicy({ workers: { other: 1 } }), /workers\.other is not a known policy key/);
  });

  it("builds the doorbell preamble for each git/shell combination", () => {
    const p = (git: string, shell: string) => ({ workers: { git, shell }, lead: "claude" });
    assert.strictEqual(workerInstructions(p("none", "plain-only"), "zoo"), "Plain commands only: no pipes, no &&, no 2>&1. Do not run git.");
    assert.strictEqual(workerInstructions(p("none", "any"), "zoo"), "Do not run git.");
    assert.strictEqual(
      workerInstructions(p("commit-only", "plain-only"), "zoo"),
      "Plain commands only: no pipes, no &&, no 2>&1. You may commit (git add/commit) as zoo; never push, merge, tag or rewrite history."
    );
    assert.strictEqual(
      workerInstructions(p("commit-only", "any"), "zoo"),
      "You may commit (git add/commit) as zoo; never push, merge, tag or rewrite history."
    );
    assert.strictEqual(
      workerInstructions(p("full", "plain-only"), "zoo"),
      "Plain commands only: no pipes, no &&, no 2>&1. You may use git, but push and merge are for the lead (claude) only."
    );
    assert.strictEqual(workerInstructions(p("full", "any"), "zoo"), "You may use git, but push and merge are for the lead (claude) only.");
    assert.strictEqual(
      workerInstructions(p("none", "plain-only"), "claude"),
      "Plain commands only: no pipes, no &&, no 2>&1. You may use git; as the lead you may push and merge.",
      "the lead is not bound by the workers' git policy"
    );
    const withHandle = { handles: { zoo: "bob-briefcase/zoo" }, workers: { git: "commit-only", shell: "any" } };
    assert.strictEqual(
      workerInstructions(withHandle, "zoo"),
      "You may commit (git add/commit) as bob-briefcase/zoo; never push, merge, tag or rewrite history. " +
        "Your handle is bob-briefcase/zoo; sign commits and posts with it. " +
        "Commit identity: git -c user.name=bob-briefcase/zoo -c user.email=bob-briefcase-zoo@users.noreply.github.com commit ..."
    );
  });

  it("gates needs against the recipient's policy (policy beats brief)", () => {
    const none = { workers: { git: "none", shell: "plain-only" }, lead: "claude" };
    assert.deepStrictEqual(refusedNeed(none, "zoo", ["git:commit"])!.rule, 'workers.git is "none" for seat "zoo"');
    assert.strictEqual(refusedNeed(none, "zoo", ["shell:any"])!.need, "shell:any");
    assert.strictEqual(refusedNeed(none, "zoo", ["git:push"])!.need, "git:push", "push is lead-only");
    assert.strictEqual(refusedNeed(none, "claude", ["git:push", "git:merge"]), null, "the lead may push and merge");
    const commitOnly = { workers: { git: "commit-only", shell: "any" }, lead: "claude" };
    assert.strictEqual(refusedNeed(commitOnly, "zoo", ["git:commit"]), null);
    assert.strictEqual(refusedNeed(commitOnly, "zoo", ["git:tag"])!.need, "git:tag");
    assert.strictEqual(refusedNeed(commitOnly, "zoo", ["shell:any"]), null);
    assert.strictEqual(refusedNeed(undefined, "zoo", ["git:push"]), null, "no policy file → no gating, today's behaviour");
  });

  it("a refused send is never delivered: the sender is told at once and the audit records it", () => {
    const ws = tmpWs();
    writePolicy(ws, {
      workspace: "rfp-platform",
      handles: { claude: "ws-a", zoo: "ws-a/zoo" },
      workers: { git: "none", shell: "plain-only" },
      lead: "claude",
    });
    const result = sendMessage(ws, "claude", "zoo", "please push", { needs: ["git:push"] });
    assert.strictEqual(result.refusal, true);
    assert.strictEqual(result.subject, "refused");
    assert.strictEqual(result.to, "claude", "the refusal goes back to the sender");
    assert.match(result.body, /REFUSED by workspace policy/);
    assert.match(result.body, /lead-only/);
    assert.strictEqual(readInbox(ws, "zoo").length, 0, "nothing was delivered to zoo");
    const back = readInbox(ws, "claude", { ack: true });
    assert.strictEqual(back.length, 1);
    assert.strictEqual(back[0].refusal, true);
    const audit = fs.readFileSync(auditFile(ws), "utf8");
    assert.match(audit, /message-refused/);
  });

  it("an allowed send is delivered and carries fromHandle; list_agents shows handle and workspace", () => {
    const ws = tmpWs();
    writePolicy(ws, {
      workspace: "agenticsquadtemplate",
      handles: { claude: "agentic-squad", zoo: "agentic-squad/zoo" },
      workers: { git: "commit-only", shell: "plain-only" },
      lead: "claude",
    });
    const sent = sendMessage(ws, "claude", "zoo", "commit the fix", { needs: ["git:commit"] });
    assert.strictEqual(sent.refusal, undefined);
    assert.strictEqual(sent.fromHandle, "agentic-squad");
    const got = readInbox(ws, "zoo", { ack: true });
    assert.strictEqual(got[0].fromHandle, "agentic-squad");
    const zoo = listAgents(ws).find((a) => a.name === "zoo")!;
    assert.strictEqual(zoo.handle, "agentic-squad/zoo");
    assert.strictEqual(zoo.workspace, "agenticsquadtemplate");
    const claude = listAgents(ws).find((a) => a.name === "claude")!;
    assert.strictEqual(claude.handle, "agentic-squad");
  });

  it("init --workspace-name/--handle writes policy.json and never overwrites other keys", () => {
    const ws = tmpWs();
    seedRuntime(ws);
    execFileSync(process.execPath, [cli, "init", ws]);
    execFileSync(
      process.execPath,
      [cli, "init", ws, "--workspace-name", "agenticsquadtemplate", "--handle", "claude=bob-briefcase", "--handle", "zoo=bob-briefcase/zoo"]
    );
    let p = JSON.parse(fs.readFileSync(policyFile(ws), "utf8"));
    assert.strictEqual(p.workspace, "agenticsquadtemplate");
    assert.deepStrictEqual(p.handles, { claude: "bob-briefcase", zoo: "bob-briefcase/zoo" });
    p.owner = "Martin Sharkey";
    fs.writeFileSync(policyFile(ws), JSON.stringify(p, null, 2));
    execFileSync(process.execPath, [cli, "init", ws, "--handle", "bob=ws-a"]);
    p = JSON.parse(fs.readFileSync(policyFile(ws), "utf8"));
    assert.strictEqual(p.owner, "Martin Sharkey", "other keys are never overwritten");
    assert.strictEqual(p.handles.bob, "ws-a", "handles merge");
    assert.strictEqual(p.handles.zoo, "bob-briefcase/zoo");
    let failed = false;
    try {
      execFileSync(process.execPath, [cli, "init", ws, "--handle", "a=dup", "--handle", "b=dup"]);
    } catch (e: any) {
      failed = true;
      assert.match(`${e.message} ${String(e.stderr ?? "")}`, /duplicate handle/);
    }
    assert.ok(failed, "duplicate handles are refused");
  });
});
