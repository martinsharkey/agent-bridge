// v0.7.0 (#59): interrupt and queue control, mailbox level. Authority comes
// only from policy.json (`lead`, `interruptibleBy`) or the human seat; every
// attempt — applied or refused — is audited in the hash chain.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { validatePolicy } from "../server/src/policy.js";
import {
  sendMessage,
  readInbox,
  heartbeat,
  interruptSeat,
  listQueue,
  dropQueued,
  reorderQueue,
  queuedFor,
  loadPolicy,
} from "../server/src/mailbox.js";

const tmpWs = () => (() => { const ws = mkdtemp("agent-bridge-"); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); return ws; })();

const readAudit = (ws: string) =>
  fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

function leadWs(lead = "claude") {
  const ws = tmpWs();
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "test-ws", lead }));
  heartbeat(ws, "zoo");
  heartbeat(ws, "claude");
  heartbeat(ws, "mallory");
  return ws;
}

describe("#59 interrupt: authority, audit, next instruction", () => {
  it("an interrupt by the policy lead is recorded, audited, and writes the doorbell instruction file", () => {
    const ws = leadWs();
    const r = interruptSeat(ws, "claude", "zoo", "wrong direction", "");
    assert.strictEqual(r.applied, true);
    const file = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "interrupt-zoo.json"), "utf8"));
    assert.strictEqual(file.by, "claude");
    assert.strictEqual(file.reason, "wrong direction");
    const audit = readAudit(ws).filter((e) => e.event === "seat-interrupted");
    assert.strictEqual(audit.length, 1);
    assert.strictEqual(audit[0].seat, "claude");
    assert.strictEqual(audit[0].target, "zoo");
  });

  it("an interrupt from a seat without the role is refused and audited", () => {
    const ws = leadWs();
    assert.throws(() => interruptSeat(ws, "mallory", "zoo", "hijack"), /only the policy lead \(claude\), a seat in zoo's interruptibleBy list, or the human seat can interrupt zoo/);
    const refused = readAudit(ws).filter((e) => e.event === "interrupt-refused");
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(refused[0].seat, "mallory");
    assert.strictEqual(refused[0].target, "zoo");
    // Nothing was written for the doorbell to act on.
    assert.ok(!fs.existsSync(path.join(ws, ".agent-bridge", "interrupt-zoo.json")));
  });

  it("a seat never grants itself interrupt rights: policy validation rejects a self-listing", () => {
    assert.throws(
      () => validatePolicy({ workspace: "w", interruptibleBy: { mallory: ["mallory"] } }),
      /must not include mallory itself/,
    );
    const ws = tmpWs();
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "w", interruptibleBy: { mallory: ["mallory"] } }));
    // An invalid policy loads as an error, so nobody gains rights from it.
    const pr = loadPolicy(ws);
    assert.ok(pr.error, "the self-granted policy is rejected");
  });

  it("interruptibleBy grants exactly the listed seat, and the human seat always", () => {
    const ws = tmpWs();
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "w", interruptibleBy: { zoo: ["bob"] } }));
    heartbeat(ws, "zoo"); heartbeat(ws, "bob"); heartbeat(ws, "mallory"); heartbeat(ws, "claude");
    // bob is listed, the lead is unset: claude has no right here.
    assert.throws(() => interruptSeat(ws, "claude", "zoo", "x"), /can interrupt zoo/);
    assert.strictEqual(interruptSeat(ws, "bob", "zoo", "listed seat").applied, true);
    assert.strictEqual(interruptSeat(ws, "human", "zoo", "owner override").applied, true);
    // A seat can never interrupt itself, listed or not.
    fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "w", interruptibleBy: { zoo: ["zoo", "bob"] } }));
    assert.throws(() => interruptSeat(ws, "zoo", "zoo", "self"), /can interrupt zoo/);
  });

  it("an interrupt with an instruction queues it from the interrupter, ahead of anything queued", () => {
    const ws = leadWs();
    sendMessage(ws, "claude", "zoo", "older queued work");
    sendMessage(ws, "bob", "zoo", "other queued work");
    const r = interruptSeat(ws, "claude", "zoo", "stop, do this instead", "the one next instruction");
    assert.strictEqual(r.applied, true);
    const queue = queuedFor(ws, "zoo");
    assert.strictEqual(queue.length, 3, "the instruction joins the queue as a real request");
    assert.strictEqual(queue[0].from, "claude");
    assert.match(queue[0].body, /the one next instruction/);
    assert.strictEqual(queue[0].subject, "interrupt");
    assert.ok(typeof queue[0].queuePriority === "number", "the instruction carries a front priority");
    assert.ok((queue[0].queuePriority as number) < (queue[1].queuePriority ?? 0), "it sorts ahead of the plain queued requests");
    const audit = readAudit(ws).filter((e) => e.event === "seat-interrupted");
    assert.strictEqual(audit[0].instructionId, queue[0].id, "the audit names the instruction message");
  });
});

describe("#59 queue control: list, drop, reorder", () => {
  it("the lead lists the worker's queue; a seat without the role is refused", () => {
    const ws = leadWs();
    const a = sendMessage(ws, "bob", "zoo", "first");
    const b = sendMessage(ws, "carol", "zoo", "second");
    const q = listQueue(ws, "claude", "zoo");
    assert.deepStrictEqual(q.map((e) => e.id), [a.id, b.id]);
    assert.strictEqual(q[0].from, "bob");
    assert.match(q[1].preview, /second/);
    // The seat itself may see its own queue; an unrelated seat may not.
    assert.strictEqual(listQueue(ws, "zoo", "zoo").length, 2);
    assert.throws(() => listQueue(ws, "mallory", "zoo"), /can list zoo's queue/);
  });

  it("a dropped queued request tells its requester once and is never delivered", () => {
    const ws = leadWs();
    const keep = sendMessage(ws, "bob", "zoo", "keep me");
    const drop = sendMessage(ws, "carol", "zoo", "drop me");
    const r = dropQueued(ws, "claude", "zoo", drop.id, "no longer wanted");
    assert.strictEqual(r.dropped, true);
    // carol is told exactly once, linked so a waiting ask resolves.
    const told = readInbox(ws, "carol", { ack: true });
    assert.strictEqual(told.length, 1);
    assert.strictEqual(told[0].replyTo, drop.id);
    assert.strictEqual(told[0].subject, "dropped");
    assert.match(told[0].body, /QUEUED REQUEST DROPPED by claude: no longer wanted/);
    assert.strictEqual(readInbox(ws, "carol").length, 0, "told once, not per tick");
    // zoo never sees the dropped request as new work; the other survives.
    const zooInbox = readInbox(ws, "zoo", { ack: true });
    assert.deepStrictEqual(zooInbox.map((m) => m.id), [keep.id]);
    // Audited.
    const audit = readAudit(ws).filter((e) => e.event === "queue-drop");
    assert.strictEqual(audit.length, 1);
    assert.strictEqual(audit[0].seat, "claude");
    assert.strictEqual(audit[0].target, "zoo");
    assert.strictEqual(audit[0].messageId, drop.id);
    assert.strictEqual(audit[0].issuer, "carol");
    // Dropping twice is safe.
    assert.strictEqual(dropQueued(ws, "claude", "zoo", drop.id, "again").dropped, false);
    assert.strictEqual(readInbox(ws, "carol").length, 0, "no second drop note");
  });

  it("a drop from a seat without the role is refused, audited, and changes nothing", () => {
    const ws = leadWs();
    const req = sendMessage(ws, "bob", "zoo", "stay");
    assert.throws(() => dropQueued(ws, "mallory", "zoo", req.id, "x"), /can interrupt zoo/);
    const refused = readAudit(ws).filter((e) => e.event === "interrupt-refused");
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(readInbox(ws, "zoo", { ack: true }).length, 1, "the request is still queued");
    assert.strictEqual(readInbox(ws, "bob").length, 0, "the requester was not told anything");
  });

  it("reorder moves a request ahead of another (or to the front), and is audited", () => {
    const ws = leadWs();
    const a = sendMessage(ws, "bob", "zoo", "first");
    const b = sendMessage(ws, "carol", "zoo", "second");
    const c = sendMessage(ws, "dave", "zoo", "third");
    assert.deepStrictEqual(queuedFor(ws, "zoo").map((m) => m.id), [a.id, b.id, c.id]);
    // Move c ahead of a (before the current first) — it becomes the next work.
    const r = reorderQueue(ws, "claude", "zoo", c.id, a.id);
    assert.strictEqual(r.reordered, true);
    assert.deepStrictEqual(queuedFor(ws, "zoo").map((m) => m.id), [c.id, a.id, b.id]);
    // Move b to the front with no target.
    reorderQueue(ws, "claude", "zoo", b.id);
    assert.deepStrictEqual(queuedFor(ws, "zoo").map((m) => m.id), [b.id, c.id, a.id]);
    const audit = readAudit(ws).filter((e) => e.event === "queue-reorder");
    assert.strictEqual(audit.length, 2);
    assert.strictEqual(audit[0].messageId, c.id);
    assert.strictEqual(audit[0].before, a.id);
    assert.strictEqual(audit[1].position, "front");
    // A reorder from a seat without the role is refused.
    assert.throws(() => reorderQueue(ws, "mallory", "zoo", a.id), /can interrupt zoo/);
  });

  it("reordering a message that is not in the seat's queue is refused with a clear error", () => {
    const ws = leadWs();
    const elsewhere = sendMessage(ws, "bob", "claude", "not zoo's");
    assert.throws(() => reorderQueue(ws, "claude", "zoo", elsewhere.id), /not waiting in zoo's queue/);
  });
});
