// #253: a worker the doorbell starts tasks for calls read_inbox during a task.
// Requests still waiting in its queue must stay queued.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp } from "./helpers/temp-dir.js";

const mb: any = await import("../server/src/mailbox.js");

function ws(): string {
  const w = mkdtemp("ab-253-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), "{}");
  return w;
}
const ids = (list: any[]) => list.map((m) => m.id);

describe("#253: reading the inbox does not empty a doorbell-driven seat's queue", () => {
  it("keeps waiting requests queued and shows them marked as queued", () => {
    const w = ws();
    mb.beatDoorbell(w, "zoo", "win1");
    const a = mb.sendMessage(w, "lead", "zoo", "first");
    const b = mb.sendMessage(w, "lead", "zoo", "second");
    const note = mb.sendMessage(w, "lead", "*", "for everyone");
    const got = mb.readAsAgent(w, "zoo", { ack: true });
    assert.deepStrictEqual(ids(mb.queuedFor(w, "zoo")), [a.id, b.id]);
    for (const id of [a.id, b.id]) assert.ok(got.find((m: any) => m.id === id).queued);
    assert.strictEqual(got.find((m: any) => m.id === note.id).queued, undefined);
    assert.ok(!ids(mb.readAsAgent(w, "zoo", { ack: true })).includes(note.id), "everything else is marked read");
  });

  it("marks queued requests as not to be acted on in the delivery", () => {
    const w = ws();
    mb.beatDoorbell(w, "zoo", "win1");
    mb.sendMessage(w, "lead", "zoo", "first");
    const [m] = mb.deliveryFor(w, "zoo", mb.readAsAgent(w, "zoo", { ack: true })).messages;
    assert.strictEqual(m.forYou, false);
    assert.match(m.queued, /do not act/i);
  });

  it("wait_for_messages does not empty the queue either", async () => {
    const w = ws();
    mb.beatDoorbell(w, "zoo", "win1");
    const a = mb.sendMessage(w, "lead", "zoo", "first");
    await mb.waitForMessages(w, "zoo", 2000);
    assert.deepStrictEqual(ids(mb.queuedFor(w, "zoo")), [a.id]);
  });

  it("wait_for_messages still waits for a reply while a request is queued", async () => {
    const w = ws();
    mb.beatDoorbell(w, "zoo", "win1");
    const a = mb.sendMessage(w, "lead", "zoo", "first");
    const q = mb.sendMessage(w, "zoo", "lead", "which branch?");
    setTimeout(() => mb.sendMessage(w, "lead", "zoo", "main", { replyTo: q.id }), 400);
    const got = await mb.waitForMessages(w, "zoo", 5000);
    assert.ok(got.some((m: any) => m.replyTo === q.id), "the wait must end with the reply, not on the queued request");
    assert.deepStrictEqual(ids(mb.queuedFor(w, "zoo")), [a.id]);
  });

  it("a seat with no live doorbell reads its requests as before", () => {
    const w = ws();
    mb.sendMessage(w, "lead", "claude", "hello");
    const [m] = mb.readAsAgent(w, "claude", { ack: true });
    assert.strictEqual(m.queued, undefined);
    assert.deepStrictEqual(mb.queuedFor(w, "claude"), []);
  });
});
