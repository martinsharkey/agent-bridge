// #219: a lead's brief is checked against the worker's workspace guardrail and
// the bridge guides the lead: an approved external folder (workers.allowedRoots,
// set by the owner) is allowed; a refusal names the rule, the path and the fix;
// a delivered brief carries a note saying which rule was checked and passed.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { sendMessage } from "../server/src/mailbox.js";
import { outsideWorkspacePath, validatePolicy } from "../server/src/policy.js";

void fileURLToPath;

function mkWs(workers: Record<string, unknown>): string {
  const ws = mkdtemp("ab219-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.17", hosts: [], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "claude", workers }));
  return ws;
}

describe("#219 guardrail guidance for the lead", () => {
  it("validatePolicy accepts workers.allowedRoots as absolute paths and rejects anything else", () => {
    const p = validatePolicy({ workers: { files: "workspace-only", allowedRoots: ["/approved/area"] } });
    assert.deepStrictEqual(p.workers?.allowedRoots, ["/approved/area"]);
    assert.throws(() => validatePolicy({ workers: { allowedRoots: ["relative/dir"] } }), /allowedRoots/);
    assert.throws(() => validatePolicy({ workers: { allowedRoots: "/approved" } }), /allowedRoots/);
  });

  it("outsideWorkspacePath lets a path inside an approved root through, and still flags other outside paths", () => {
    const ws = mkWs({ files: "workspace-only" });
    const root = path.join(path.dirname(ws), "approved-area");
    assert.strictEqual(outsideWorkspacePath(ws, `use ${root}/wt-a/file.ts`), `${root}/wt-a/file.ts`, "outside without an approval is flagged");
    assert.strictEqual(outsideWorkspacePath(ws, `use ${root}/wt-a/file.ts`, [root]), null, "inside an approved root passes");
    assert.strictEqual(outsideWorkspacePath(ws, `use ${root}-other/file.ts`, [root]), `${root}-other/file.ts`, "a sibling that only shares the prefix is still outside");
  });

  it("a drive-letter path inside an approved drive-letter root passes; another folder on that drive is flagged", () => {
    const ws = mkWs({ files: "workspace-only" });
    assert.strictEqual(outsideWorkspacePath(ws, "open C:\\work\\wt\\a.ts", ["C:\\work\\wt"]), null, "inside the approved root");
    assert.strictEqual(outsideWorkspacePath(ws, "open c:/work/wt/a.ts", ["C:\\work\\wt"]), null, "case and separator insensitive");
    assert.strictEqual(outsideWorkspacePath(ws, "open C:\\work\\other\\a.ts", ["C:\\work\\wt"]), "C:\\work\\other\\a.ts", "a sibling folder is still outside");
    assert.strictEqual(outsideWorkspacePath(ws, "open C:\\work\\wt\\a.ts"), "C:\\work\\wt\\a.ts", "without the root it is flagged");
  });

  it("a refusal names the rule, the path and the fix", () => {
    const ws = mkWs({ files: "workspace-only" });
    const r = sendMessage(ws, "claude", "zoo", "Work in /somewhere/else/wt and read /somewhere/else/brief.md");
    assert.strictEqual(r.refusal, true);
    assert.match(r.body, /rule: workers\.files = "workspace-only"/);
    assert.match(r.body, /\/somewhere\/else\/wt/);
    assert.match(r.body, /create the worktree and briefs inside the workspace/i);
    assert.match(r.body, /workers\.allowedRoots/);
    assert.match(r.body, /owner/i);
  });

  it("a delivered brief carries a note naming the rule that was checked", () => {
    const ws = mkWs({ files: "workspace-only" });
    const ok = sendMessage(ws, "claude", "zoo", "Work in tmp/wt-a and read tmp/brief.md");
    assert.strictEqual(ok.refusal, undefined);
    assert.match(String(ok.guardrailNote), /workers\.files = "workspace-only"/);
    assert.match(String(ok.guardrailNote), /not proof/i, "the note says a pass is not proof");
    assert.doesNotMatch(String(ok.guardrailNote), /every path in this brief is inside/i);
  });

  it("a brief naming a path in an approved root is delivered with the root named in the note", () => {
    const base = mkdtemp("ab219-root-");
    const ws = mkWs({ files: "workspace-only", allowedRoots: [base] });
    const ok = sendMessage(ws, "claude", "zoo", `Read ${base}/notes.md`);
    assert.strictEqual(ok.refusal, undefined);
    assert.match(String(ok.guardrailNote), new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("no note and no check when the rule is off", () => {
    const ws = mkWs({});
    const ok = sendMessage(ws, "claude", "zoo", "Read /anywhere/file.md");
    assert.strictEqual(ok.refusal, undefined);
    assert.strictEqual(ok.guardrailNote, undefined);
  });
});
