import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { bridgeStatus, heartbeat } from "../server/src/mailbox.js";
import { writeInitMarker } from "../server/src/workspace.js";

describe("v218 per-seat status read model", () => {
  it("includes Bob ring state and only truthful capability fields from the shipped registry", async () => {
    const ws = mkdtemp("ab-v218-seat-status-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    const ring = { lastObserved: "unknown", ringCount: 2, lastRingAt: 1234, waitingRequestIds: ["r1"], requests: { r1: { attempts: 2, nextAttemptAt: 5000, status: "unconfirmed" } } };
    heartbeat(ws, "bob", { wakeState: ring });
    const bob = bridgeStatus(ws).seats.find((seat) => seat.name === "bob") as any;
    assert.deepStrictEqual(bob?.wakeState, ring, JSON.stringify(heartbeat(ws, "bob", { wakeState: ring })));

    const registry = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "hosts", "registry.json"), "utf8"));
    const bobHost = registry.hosts.find((host: any) => host.id === "ibm-bob");
    const codex = registry.hosts.find((host: any) => host.id === "codex");
    assert.strictEqual(bobHost.capabilities.receive.state, "confirmed-after-observed-task-event");
    assert.strictEqual(bobHost.capabilities.approval.mode, "human-only");
    assert.strictEqual(bobHost.capabilities.interrupt.mode, "queue-instruction-only");
    assert.strictEqual(codex.capabilities.receive.state, "manual-unverified");
    assert.strictEqual(codex.capabilities.interrupt.mode, "unsupported");
  });
});
