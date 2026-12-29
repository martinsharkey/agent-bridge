// The approval daemon judges `cd <worktree> && <command>` part by part, so the
// shape every worker is told to use is approved when each part is confined and
// rejected when any part is forbidden. `;`, `||` and loops still queue.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const load = () => import(pathToFileURL(path.join(root, "extension", "approval-daemon.js")).href);
const wt = "/work/tree one";
const ctx = { seat: "zoo", workspace: wt, worktree: wt, allowedRoots: [] as string[], config: {
  forbiddenText: ["sudo", "curl"], forbiddenActions: ["rm", "push", "merge", "deploy", "install"], allowedRoots: [] as string[],
} };

describe("approval daemon: lines joined by &&", () => {
  it("approves cd into the worktree then a plain command", async () => {
    const d = await load();
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && npx tsx --test test/a.test.ts 2>&1 | tail -40`).action, "approve");
  });
  it("rejects when the cd leaves the worktree", async () => {
    const d = await load();
    assert.equal(d.judgeCommand(ctx, `cd /etc && cat passwd`).action, "reject");
  });
  it("rejects when a later part is forbidden", async () => {
    const d = await load();
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && sudo ls`).action, "reject");
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && git push origin main`).action, "reject");
  });
  it("judges semicolon parts one by one: all confined approves, a forbidden part rejects", async () => {
    const d = await load();
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && ls; ls src`).action, "approve");
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && ls; sudo ls`).action, "reject");
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && ls; cat /etc/passwd`).action, "reject");
  });
  it("still queues || and loops", async () => {
    const d = await load();
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && ls || ls`).action, "queue");
    assert.equal(d.judgeCommand(ctx, `cd "${wt}" && for f in a b; do ls; done`).action, "queue");
  });
});
