// #203: status must show which seat's doorbell is ringing, how often and for
// which requests. The per-seat wakeState (the bob adapter's bounded wake-ring
// evidence) is already heartbeated onto the seat record, but bridgeStatus only
// echoes it verbatim: a raw epoch lastRingAt, no summary, nothing that says
// "this seat's doorbell is ringing NOW, for these requests". The fix adds a
// top-level `ringing` read model to BridgeStatus: one plain row per seat whose
// doorbell has waiting requests — the seat, its ring count, how long ago the
// last ring was, and the waiting request ids with their attempts and status.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";
import { bridgeStatus, heartbeat } from "../server/src/mailbox.js";
import { writeInitMarker } from "../server/src/workspace.js";

describe("#203: status shows which seat's doorbell is ringing, how often and for which requests", () => {
  it("a seat with waiting wake-ring requests is reported in a top-level ringing row", () => {
    const ws = mkdtemp("ab-v203-ring-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    const lastRingAt = Date.now() - 2 * 60_000; // 2 minutes ago
    heartbeat(ws, "bob", {
      wakeState: {
        lastObserved: "idle",
        ringCount: 3,
        lastRingAt,
        waitingRequestIds: ["r1", "r2"],
        requests: {
          r1: { attempts: 2, nextAttemptAt: Date.now() + 5000, status: "unconfirmed" },
          r2: { attempts: 1, nextAttemptAt: 0, status: "ringing" },
        },
      },
    });
    const st = bridgeStatus(ws);
    assert.ok(Array.isArray(st.ringing), `a ringing array exists: ${JSON.stringify(st)}`);
    const row = st.ringing!.find((r) => r.seat === "bob");
    assert.ok(row, `bob's ringing row exists: ${JSON.stringify(st.ringing)}`);
    assert.strictEqual(row.ringCount, 3, "how often: the ring count is carried");
    assert.strictEqual(row.waitingRequestIds.length, 2, "which requests: both waiting ids are carried");
    assert.ok(row.waitingRequestIds.includes("r1") && row.waitingRequestIds.includes("r2"), JSON.stringify(row));
    // How long ago the last ring was, as a readable age in minutes.
    assert.ok(typeof row.lastRingMinutesAgo === "number", `lastRingMinutesAgo is a number: ${JSON.stringify(row)}`);
    assert.ok(Math.abs(row.lastRingMinutesAgo - 2) <= 1, `the last ring age is about 2 minutes: ${row.lastRingMinutesAgo}`);
    // The per-request evidence rides along: attempts and status per id.
    assert.strictEqual(row.requests.r1.attempts, 2, "r1's attempts are carried");
    assert.strictEqual(row.requests.r2.status, "ringing", "r2's status is carried");
  });

  it("a seat whose doorbell has nothing waiting is not reported as ringing", () => {
    const ws = mkdtemp("ab-v203-quiet-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    // A wakeState with no waiting requests: the doorbell rang once, long ago,
    // and everything was picked up — nothing is ringing now.
    heartbeat(ws, "bob", {
      wakeState: { lastObserved: "busy", ringCount: 1, lastRingAt: Date.now() - 60_000, waitingRequestIds: [], requests: {} },
    });
    heartbeat(ws, "claude", {}); // a seat with no wakeState at all
    const st = bridgeStatus(ws);
    assert.ok(!("ringing" in st) || st.ringing!.length === 0, `no ringing row: ${JSON.stringify(st.ringing)}`);
  });

  it("a wakeState whose shape is not what the adapter writes is not reported", () => {
    const ws = mkdtemp("ab-v203-shape-");
    writeInitMarker(ws, { hosts: [], via: "init" });
    // Defensive: a malformed waitingRequestIds must not crash the read.
    heartbeat(ws, "bob", { wakeState: { lastObserved: "idle", ringCount: 1, lastRingAt: null, waitingRequestIds: "r1" as unknown as string[] } });
    const st = bridgeStatus(ws);
    assert.ok(!("ringing" in st) || st.ringing!.length === 0, `no crash, no row: ${JSON.stringify(st.ringing)}`);
  });

  it("the status tool's description names the ringing report", async () => {
    // The MCP tool text is the contract the caller reads; it must say the
    // report shows which seat's doorbell is ringing, how often and for which
    // requests (#203's own words).
    const src = fs.readFileSync(path.join(import.meta.dirname, "..", "server", "src", "index.ts"), "utf8");
    assert.match(src, /which seat's doorbell is ringing, how often and for which requests/, "the status tool description names the ringing report");
  });
});
