// #231: workers claim packages under a lease and check in with the bridge.
// Time is passed in, so nothing here sleeps.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";

const work: any = await import("../server/src/work.js");

const MIN = 60_000;
const T0 = Date.parse("2027-01-01T09:00:00Z");

function ws(lead?: string): string {
  const w = mkdtemp("ab-work-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  if (lead) fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ lead }));
  return w;
}
const add = (w: string, by: string, id: string, leaseMinutes = 10) => work.addWork(w, by, { id, title: `do ${id}`, leaseMinutes }, T0);

describe("#231: claim and check in", () => {
  it("a free agent claims the oldest package; two agents never get the same one", () => {
    const w = ws("lead");
    add(w, "lead", "a");
    add(w, "lead", "b");
    assert.strictEqual(work.claimWork(w, "one", T0).package.id, "a");
    assert.strictEqual(work.claimWork(w, "two", T0).package.id, "b");
    assert.strictEqual(work.claimWork(w, "three", T0).package, null);
  });

  it("claiming again returns the package already held, with its checkpoints", () => {
    const w = ws();
    add(w, "one", "a");
    add(w, "one", "b");
    const c = work.claimWork(w, "one", T0);
    work.checkInWork(w, "one", { id: "a", leaseId: c.leaseId, note: "step 1 done" }, T0 + MIN);
    const again = work.claimWork(w, "one", T0 + 2 * MIN);
    assert.strictEqual(again.package.id, "a");
    assert.strictEqual(again.leaseId, c.leaseId);
    assert.deepStrictEqual(again.package.checkpoints.map((p: any) => p.note), ["step 1 done"]);
  });

  it("a silent agent's package is requeued only after lease plus grace, and keeps its checkpoints", () => {
    const w = ws();
    add(w, "one", "a");
    const first = work.claimWork(w, "one", T0);
    work.checkInWork(w, "one", { id: "a", leaseId: first.leaseId, note: "half done" }, T0);
    assert.strictEqual(work.claimWork(w, "two", T0 + 14 * MIN).package, null, "inside the grace period");
    const second = work.claimWork(w, "two", T0 + 16 * MIN);
    assert.strictEqual(second.package.id, "a");
    assert.strictEqual(second.package.checkpoints[0].note, "half done");
    assert.notStrictEqual(second.leaseId, first.leaseId);
  });

  it("the old holder cannot check in or finish once someone else has the package", () => {
    const w = ws();
    add(w, "one", "a");
    const first = work.claimWork(w, "one", T0);
    const second = work.claimWork(w, "two", T0 + 60 * MIN);
    assert.throws(() => work.checkInWork(w, "one", { id: "a", leaseId: first.leaseId }, T0 + 61 * MIN), /no longer yours/);
    assert.throws(() => work.completeWork(w, "one", { id: "a", leaseId: first.leaseId, note: "late" }, T0 + 61 * MIN), /no longer yours/);
    assert.strictEqual(work.completeWork(w, "two", { id: "a", leaseId: second.leaseId, note: "ok" }, T0 + 62 * MIN).package.status, "done");
  });

  it("a check-in extends the lease, so a slow agent keeps its package", () => {
    const w = ws();
    add(w, "one", "a");
    const c = work.claimWork(w, "one", T0);
    work.checkInWork(w, "one", { id: "a", leaseId: c.leaseId, extendMinutes: 120 }, T0 + 9 * MIN);
    assert.strictEqual(work.claimWork(w, "two", T0 + 100 * MIN).package, null);
  });

  it("with a policy lead, only the lead or the human adds work", () => {
    const w = ws("lead");
    assert.throws(() => add(w, "worker", "a"), /only the policy lead/);
    add(w, "human", "a");
  });

  it("duplicate ids are refused, and a damaged state file is an error, never an empty queue", () => {
    const w = ws();
    add(w, "one", "a");
    assert.throws(() => add(w, "one", "a"), /already exists/);
    fs.writeFileSync(path.join(w, ".agent-bridge", "work", "packages.json"), "{oops");
    assert.throws(() => work.claimWork(w, "one", T0), /unreadable/);
  });
});
