import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { bridgeStatus, heartbeat, sendMessage, approvalHash } from "../server/src/mailbox.js";
import { writeInitMarker } from "../server/src/workspace.js";
import { validatePolicy } from "../server/src/policy.js";

describe("v218 approval status and delegated subtask configuration", () => {
  it("status lists a pending approval's request id, exact hash and age", () => {
    const ws = mkdtemp("ab-v218-status-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    heartbeat(ws, "zoo");
    const request = sendMessage(ws, "claude", "zoo", "run configured work");
    const exactText = "command:npm run test";
    const recordedAt = Date.now() - 120_000;
    fs.writeFileSync(path.join(ws, ".agent-bridge", "approval-zoo.json"), JSON.stringify({
      requestId: request.id,
      text: exactText,
      askTs: recordedAt,
    }));

    const status = bridgeStatus(ws);
    const zoo = status.seats.find((seat) => seat.name === "zoo");
    assert.deepStrictEqual(zoo?.pendingApproval, {
      requestId: request.id,
      hash: approvalHash("command", "npm run test"),
      ageMinutes: 2,
    });
  });

  it("status lists approval records with no inflight request as orphaned", () => {
    const ws = mkdtemp("ab-v218-orphan-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    heartbeat(ws, "zoo");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "approval-zoo.json"), JSON.stringify({ requestId: "orphan-request", text: "command:npm run test", askTs: Date.now() }));

    const status = bridgeStatus(ws);
    assert.strictEqual(status.orphanApprovals?.[0]?.seat, "zoo");
    assert.strictEqual(status.orphanApprovals?.[0]?.requestId, "orphan-request");
    assert.ok(status.orphanApprovals?.[0]?.hash);
  });

  it("policy accepts a positive configured delegated-subtask stall threshold and rejects invalid values", () => {
    assert.deepStrictEqual(validatePolicy({ subtasks: { stallMinutes: 4 } }).subtasks, { stallMinutes: 4 });
    assert.throws(() => validatePolicy({ subtasks: { stallMinutes: 0 } }), /stallMinutes must be a positive/);
    assert.throws(() => validatePolicy({ subtasks: { otherLimit: 4 } }), /not a known policy key/);
  });
});
