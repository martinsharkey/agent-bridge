// The approval daemon judges the content of an approval alert (the command or
// the tool JSON), not the alert's kind sentence, and approves path tools only
// inside the worktree or an allowed root.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const load = () => import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
const wt = "/work/tree";
const ctx = { seat: "zoo", workspace: wt, worktree: wt, allowedRoots: [] as string[], config: {
  forbiddenText: ["sudo", "curl", "id_rsa"], forbiddenActions: ["rm", "push", "merge", "deploy", "install"], allowedRoots: ["/other/root"],
} };
const alert = (kind: string, content: string) =>
  `Zoo Code is waiting for a human approval click (${kind}):\n\n${content}\n\nTo decide it through the bridge (issuer or lead only): the decide tool.\n\n(on your request abc)`;

describe("approval daemon: judging an alert body", () => {
  it("judges the command, not the kind sentence (which contains the word for)", async () => {
    const d = await load();
    assert.equal(d.judgePrompt(ctx, alert("command", `cd ${wt} && npx tsx --test test/a.test.ts 2>&1 | tail -40`)).action, "approve");
  });
  it("approves a readFile inside the worktree or an allowed root", async () => {
    const d = await load();
    const j = (p: string) => JSON.stringify({ tool: "readFile", path: p, isOutsideWorkspace: true, content: p, reason: "(lines 1-9)", startLine: 1 });
    assert.equal(d.judgePrompt(ctx, alert("tool", j(`${wt}/extension/a.js`))).action, "approve");
    assert.equal(d.judgePrompt(ctx, alert("tool", j("/other/root/b.js"))).action, "approve");
  });
  it("rejects a readFile outside every root, and a forbidden path", async () => {
    const d = await load();
    const j = (p: string) => JSON.stringify({ tool: "readFile", path: p, content: p });
    assert.equal(d.judgePrompt(ctx, alert("tool", j("/etc/passwd"))).action, "reject");
    assert.equal(d.judgePrompt(ctx, alert("tool", j(`${wt}/../elsewhere/x`))).action, "reject");
    assert.equal(d.judgePrompt(ctx, alert("tool", j(`${wt}/id_rsa`))).action, "reject");
  });
  it("queues a tool it does not know and a body it cannot read", async () => {
    const d = await load();
    assert.equal(d.judgePrompt(ctx, alert("tool", JSON.stringify({ tool: "browser_action", path: wt }))).action, "queue");
    assert.equal(d.judgePrompt(ctx, "no kind here").action, "queue");
  });
  it("approves an edit inside the worktree", async () => {
    const d = await load();
    const body = alert("tool", JSON.stringify({ tool: "editedExistingFile", path: `${wt}/src/x.ts`, diff: "..." }));
    assert.equal(d.judgePrompt(ctx, body).action, "approve");
  });
});
