// #78: workers.files = "workspace-only". A lead's brief that sends a worker
// outside the workspace (the hub code, an outside repo) makes the host's own
// safeguard ask the owner to approve each read, one at a time (30 Oct
// incident). The policy refuses such a brief at send/ask — the same point
// refusedNeed gates capabilities — and bounces it back to the sender with
// instructions to raise the outside read with the lead as a bridge question.
// The worker's own preamble (workerInstructions) says the same. doctor
// reports the policy.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { sendMessage, readInbox } from "../server/src/mailbox.js";
import { outsideWorkspacePath, workerInstructions, validatePolicy } from "../server/src/policy.js";

const ws0 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function mkWs(): string {
  const ws = mkdtemp("ab78-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.7.1", hosts: [], at: new Date().toISOString(), via: "init" }));
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "claude", workers: { files: "workspace-only" } }));
  return ws;
}

describe("#78 workers.files = workspace-only", () => {
  it("validatePolicy accepts workers.files workspace-only and rejects any other value", () => {
    const p = validatePolicy({ workers: { files: "workspace-only" } });
    assert.strictEqual(p.workers?.files, "workspace-only");
    assert.throws(() => validatePolicy({ workers: { files: "anywhere" } }), /workers\.files/);
  });

  it("outsideWorkspacePath: a brief with ~/elsewhere/file is flagged; workspace paths and relatives are not", () => {
    const ws = mkWs();
    assert.strictEqual(outsideWorkspacePath(ws, "ingest ~/elsewhere/file.md through the hub"), "~/elsewhere/file.md");
    assert.strictEqual(outsideWorkspacePath(ws, `read ${path.join(ws, "corpora", "a.md")}`), null, "an absolute path inside the workspace passes");
    assert.strictEqual(outsideWorkspacePath(ws, "read src/foo.ts and corpora/bar.md"), null, "relative paths are left alone");
    assert.strictEqual(outsideWorkspacePath(ws, "see /etc/hosts"), "/etc/hosts", "a POSIX absolute path outside is flagged");
    // Windows-shaped paths must be handled even when asserted on macOS.
    assert.strictEqual(outsideWorkspacePath("C:\\work\\repo", "open D:\\hub\\code"), "D:\\hub\\code", "another drive is outside");
    assert.strictEqual(outsideWorkspacePath("C:\\work\\repo", "open C:\\work\\repo\\src\\a.ts"), null, "same-drive inside path passes (case/separator-insensitive)");
    assert.strictEqual(outsideWorkspacePath("C:\\work\\repo", "open c:/work/other/x.md"), "c:/work/other/x.md", "same drive, outside, is flagged");
  });

  it("a brief naming an outside path is refused and bounced to the sender; a workspace-only brief is delivered", () => {
    const ws = mkWs();
    // The refused brief (issue's done-when: ~/elsewhere/file).
    const r = sendMessage(ws, "claude", "zoo", "Ingest the documents at ~/elsewhere/file through the hub's normal path.");
    assert.strictEqual(r.refusal, true, "the send returns a refusal, not a delivery");
    assert.strictEqual(r.to, "claude", "the refusal goes back to the sender");
    assert.match(r.body, /REFUSED by workspace policy/);
    assert.match(r.body, /workspace-only/);
    assert.match(r.body, /outside the workspace/);
    assert.match(r.body, /\(".*elsewhere.*"\)/, "the refusal names the offending path");
    // Nothing reached the worker.
    assert.strictEqual(readInbox(ws, "zoo").length, 0, "the worker's inbox is empty");
    // The allowed brief: workspace paths only.
    const ok = sendMessage(ws, "claude", "zoo", "Ingest corpora/inbox/new-source.md into the corpus.");
    assert.strictEqual(ok.refusal, undefined, "a workspace-only brief is delivered");
    assert.strictEqual(readInbox(ws, "zoo").filter((m) => m.id === ok.id).length, 1, "it is in the worker's inbox");
    // The lead is never gated: a brief TO the lead naming an outside path goes through.
    const toLead = sendMessage(ws, "zoo", "claude", "please read /etc/hosts and summarise");
    assert.strictEqual(toLead.refusal, undefined, "the lead may be sent outside paths");
    // A broadcast is information only; the gate does not apply.
    const bc = sendMessage(ws, "claude", "*", "fyi: ~/elsewhere/file exists");
    assert.strictEqual(bc.refusal, undefined, "broadcasts are not gated");
  });

  it("the worker preamble says to stay inside and raise outside reads with the lead; doctor reports the policy", async () => {
    const ws = mkWs();
    const policy = validatePolicy(JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "policy.json"), "utf8")));
    const text = workerInstructions(policy, "zoo");
    assert.match(text, /inside the workspace/);
    assert.match(text, /bridge question/);
    const doctor = await import("../server/src/doctor.js");
    const check = doctor.checkPolicy(ws);
    assert.match(check.detail, /files workspace-only/);
  });

  it("without the policy the old behaviour holds: an outside path in a brief is delivered", () => {
    const ws = mkWs();
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "claude" }));
    const m = sendMessage(ws, "claude", "zoo", "go read ~/elsewhere/file");
    assert.strictEqual(m.refusal, undefined, "no files policy, no gate (today's behaviour)");
    assert.strictEqual(readInbox(ws, "zoo").filter((x) => x.id === m.id).length, 1);
  });
});
