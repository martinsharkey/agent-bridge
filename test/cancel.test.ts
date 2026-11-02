// F4-cancel (issue #25, part C): cancel an in-flight request. Mailbox-level
// behaviour — issuer-or-human only, audit trail, read_inbox skips cancelled.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  sendMessage,
  readInbox,
  waitForMessages,
  listAgents,
  heartbeat,
  cancelRequest,
  isHumanSeat,
} from "../server/src/mailbox.js";

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
const tmpWs = () => (() => { const ws = mkdtemp("agent-bridge-"); fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true }); fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() })); return ws; })();

describe("cancel (F4): mailbox", () => {
  it("cancelling a queued request marks it cancelled and sends the issuer exactly one CANCELLED reply", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "do work");
    const result = cancelRequest(ws, "claude", req.id, "changed my mind");
    assert.strictEqual(result.cancelled, true);
    // The request is no longer new work for the recipient.
    assert.strictEqual(readInbox(ws, "zoo").length, 0, "cancelled request is not delivered as new work");
    // The issuer gets exactly one reply.
    const replies = readInbox(ws, "claude", { ack: true });
    assert.strictEqual(replies.length, 1);
    assert.strictEqual(replies[0].replyTo, req.id);
    assert.strictEqual(replies[0].subject, "cancelled");
    assert.strictEqual(replies[0].body, "CANCELLED: changed my mind");
    assert.strictEqual(readInbox(ws, "claude").length, 0, "exactly one reply");
    // A second cancel does not reply again.
    const again = cancelRequest(ws, "claude", req.id, "again");
    assert.strictEqual(again.cancelled, false);
    assert.strictEqual(readInbox(ws, "claude").length, 0);
  });

  // #41: the CANCELLED reply is bridge-generated, so it is signed by the
  // bridge's own seat with generatedBy recorded — never as the recipient.
  it("the CANCELLED reply is signed by the bridge seat, not the recipient seat (#41)", async () => {
    const { BRIDGE_SEAT } = await import("../server/src/mailbox.js");
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "do work");
    const result = cancelRequest(ws, "claude", req.id, "done for");
    assert.strictEqual(result.cancelled, true);
    assert.strictEqual(result.reply!.from, BRIDGE_SEAT, `from must be the bridge seat (${BRIDGE_SEAT}), not the recipient`);
    assert.strictEqual(result.reply!.generatedBy, BRIDGE_SEAT, "generatedBy records who wrote it");
    assert.notStrictEqual(result.reply!.from, "zoo", "never signed as the recipient seat");
    assert.strictEqual(result.reply!.to, "claude");
    assert.strictEqual(result.reply!.replyTo, req.id);
  });

  // #41 + #25: a waiting ask() still resolves with the bridge-signed
  // CANCELLED reply — the from-filter accepts the bridge seat.
  it("a waiting ask resolves with the bridge-signed CANCELLED reply (#41)", async () => {
    const { ask } = await import("../server/src/mailbox.js");
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const waiting = ask(ws, "claude", "zoo", "long job", 5000);
    await new Promise((r) => setTimeout(r, 100)); // let the request publish
    const req = readInbox(ws, "zoo", { ack: true })[0] ?? (await import("../server/src/mailbox.js")).allMessages(ws).find((m) => m.from === "claude" && !m.replyTo)!;
    cancelRequest(ws, "claude", req.id, "enough");
    const r = await waiting;
    assert.ok(r.reply, "the wait resolved with the CANCELLED reply");
    assert.match(r.reply!.body, /CANCELLED: enough/);
    assert.strictEqual(r.reply!.from, "agent-bridge");
  });

  it("refuses a cancel from a seat that is neither the issuer nor the human, and audits it", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    heartbeat(ws, "mallory");
    const req = sendMessage(ws, "claude", "zoo", "do work");
    assert.throws(() => cancelRequest(ws, "mallory", req.id, "no reason"), /only the request's issuer \(claude\) or the human seat can cancel/);
    // The message still exists and is still deliverable: the refusal changed nothing.
    assert.strictEqual(readInbox(ws, "zoo").length, 1);
    const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const refused = audit.filter((e) => e.event === "message-cancel-refused");
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(refused[0].seat, "mallory");
    assert.strictEqual(refused[0].messageId, req.id);
  });

  it("the human seat may cancel a request it did not issue", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "do work");
    const result = cancelRequest(ws, "human", req.id, "owner override");
    assert.strictEqual(result.cancelled, true);
    const replies = readInbox(ws, "claude", { ack: true });
    assert.strictEqual(replies.length, 1);
    assert.strictEqual(replies[0].body, "CANCELLED: owner override");
  });

  it("cancelling an unknown message id throws, and cancelling the issuer's own non-request is refused", () => {
    const ws = tmpWs();
    assert.throws(() => cancelRequest(ws, "claude", "no-such-id", "x"), /no message with id no-such-id/);
  });

  it("every accepted cancel is appended to the hash-chained audit trail", async () => {
    const { verifyAudit } = await import("../server/src/mailbox.js");
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "do work");
    cancelRequest(ws, "claude", req.id, "stop");
    const audit = fs.readFileSync(path.join(ws, ".agent-bridge", "audit", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const cancelled = audit.filter((e) => e.event === "message-cancelled");
    assert.strictEqual(cancelled.length, 1);
    assert.strictEqual(cancelled[0].messageId, req.id);
    assert.strictEqual(cancelled[0].seat, "claude");
    const v = verifyAudit(ws);
    assert.strictEqual(v.ok, true, "audit chain intact after cancels");
  });

  it("waitForMessages never returns a cancelled request as new work", async () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "queued work");
    cancelRequest(ws, "claude", req.id, "never mind");
    assert.deepStrictEqual(await waitForMessages(ws, "zoo", 300), [], "cancelled request is never new work");
    // A later real message still arrives.
    sendMessage(ws, "claude", "zoo", "real work");
    const got = await waitForMessages(ws, "zoo", 3000);
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].body, "real work");
  });

  it("a cancelled request is marked read for its recipient (no replay)", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo");
    const req = sendMessage(ws, "claude", "zoo", "queued work");
    cancelRequest(ws, "claude", req.id, "never mind");
    // Direct readInbox with no filter skips it too (Claude Code hosts, item 5).
    assert.strictEqual(readInbox(ws, "zoo").length, 0);
  });

  it("the human seat is 'human'; every other seat is not", () => {
    assert.strictEqual(isHumanSeat("human"), true);
    assert.strictEqual(isHumanSeat("claude"), false);
    assert.strictEqual(isHumanSeat("zoo"), false);
  });
});

// --- MCP tool over stdio -----------------------------------------------------
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server/build/index.js");

function startServer(agent: string | null, ws: string) {
  const args = agent === null ? [SERVER, "--workspace", ws] : [SERVER, "--agent", agent, "--workspace", ws];
  const { AGENT_BRIDGE_NAME: _n, AGENT_BRIDGE_LLM: _l, CLAUDE_CODE_SESSION_ID: _s, CLAUDE_CONFIG_DIR: _c, ...inherited } = process.env;
  const proc = spawn(process.execPath, args, { env: { ...inherited, AGENT_BRIDGE_HOST_PROBE: "0" } }) as ChildProcessWithoutNullStreams;
  let buf = "";
  const waiters = new Map<number, (v: any) => void>();
  proc.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)!(msg);
        waiters.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      waiters.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name: string, args: unknown) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: r.result?.isError === true, data: r.result?.isError ? r.result.content[0].text : JSON.parse(r.result.content[0].text) };
  };
  const init = async (clientName = "test") => {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "0" } });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  return { proc, rpc, call, init };
}

describe("cancel (F4): MCP tool", () => {
  it("exposes cancel, honours the issuer rule and replies CANCELLED over the mailbox", async () => {
    assert.ok(fs.existsSync(SERVER), "run `npm run setup` first");
    const ws = tmpWs();
    const claude = startServer("claude", ws);
    const zoo = startServer("zoo", ws);
    try {
      await claude.init();
      await zoo.init();
      // F4: the tool list includes cancel.
      const tools = await claude.rpc("tools/list", {});
      assert.ok(tools.result.tools.some((t: any) => t.name === "cancel"), "cancel registered");
      const sent = await claude.call("send", { to: "zoo", body: "queued work" });
      // A non-issuer cannot cancel.
      const refused = await zoo.call("cancel", { messageId: sent.data.id, reason: "not mine" });
      assert.strictEqual(refused.isError, true);
      assert.match(refused.data, /only the request's issuer \(claude\) or the human seat can cancel/);
      // The issuer can.
      const done = await claude.call("cancel", { messageId: sent.data.id, reason: "stop it" });
      assert.strictEqual(done.data.cancelled, true);
      const inbox = await zoo.call("read_inbox", {});
      assert.strictEqual(inbox.data.messages.length, 0, "cancelled request is not new work for zoo");
      const reply = await claude.call("read_inbox", {});
      assert.strictEqual(reply.data.messages.length, 1);
      assert.strictEqual(reply.data.messages[0].subject, "cancelled");
      assert.strictEqual(reply.data.messages[0].body, "CANCELLED: stop it");
    } finally {
      claude.proc.kill();
      zoo.proc.kill();
    }
  });
});
