// Mesh sub-task 7 (plan: mesh-plan.md): messages across the mesh. A remote seat is a
// local proxy seat; messages keep their id; nothing a peer sends can speak as a
// local seat, relay to a third peer, or loop back.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeServers, linkPair, node, pairDirectly, waitFor, type Node } from "./helpers/mesh.js";
import { Mirror } from "../server/src/mesh/mirror.js";
import { Link, MeshError } from "../server/src/mesh/protocol.js";
import { loadConfig, saveConfig } from "../server/src/mesh/config.js";
import { allMessages, ask, readInbox, replyTo, sendMessage, cancelRequest } from "../server/src/mailbox.js";

const mirrors: Mirror[] = [];
after(() => {
  for (const m of mirrors) m.stop();
  closeServers();
});

interface Side {
  node: Node;
  mirror: Mirror;
  link?: Link;
}

function mirrorFor(n: Node, holder: { link?: Link }): Mirror {
  const m = new Mirror({ ws: n.ws, getConfig: () => loadConfig(n.ws), getLink: () => holder.link, log: () => {}, pollMs: 50, retryMs: 200 });
  mirrors.push(m);
  return m;
}

/** Two paired workspaces, each with a Mirror; the links are made when `connect` is called. */
function rig() {
  const a = node("alpha");
  const b = node("beta");
  pairDirectly(a, b);
  const A: Side = { node: a, mirror: undefined as unknown as Mirror };
  const B: Side = { node: b, mirror: undefined as unknown as Mirror };
  A.mirror = mirrorFor(a, A);
  B.mirror = mirrorFor(b, B);
  const peerOf = (n: Node, alias: string) => loadConfig(n.ws)!.peers.find((p) => p.alias === alias)!;
  const handler = (side: Side, other: string) => async (op: string, args: unknown) => {
    if (op !== "message") throw new MeshError("unknown_op", "no");
    return side.mirror.handleInbound(peerOf(side.node, other), args);
  };
  const connect = async () => {
    const [la, lb] = await linkPair(a, b, { handle: handler(A, "beta") }, { handle: handler(B, "alpha") });
    A.link = la;
    B.link = lb;
    A.mirror.linkUp("beta");
    B.mirror.linkUp("alpha");
    return [la, lb] as const;
  };
  A.mirror.start();
  B.mirror.start();
  return { a, b, A, B, connect };
}

describe("mesh mirror: messages and replies", () => {
  it("delivers a message to the remote seat as coming from the sender's proxy seat, with the same id", async () => {
    const { a, b, connect } = rig();
    await connect();
    const sent = sendMessage(a.ws, "zoo", "beta-bob", "hello from alpha");
    const got = await waitFor(() => readInbox(b.ws, "bob")[0], 5000, "message at beta");
    assert.strictEqual(got.id, sent.id, "the id is preserved");
    assert.strictEqual(got.from, "alpha-zoo");
    assert.strictEqual(got.body, "hello from alpha");
    assert.strictEqual(got.via, "mesh:alpha");
  });

  it("a remote reply resolves a waiting ask()", async () => {
    const { a, b, connect } = rig();
    await connect();
    const pending = ask(a.ws, "zoo", "beta-bob", "what is 2+2?", 8000);
    const req = await waitFor(() => readInbox(b.ws, "bob", { ack: true })[0], 5000, "request at beta");
    replyTo(b.ws, "bob", req.id, "four");
    const r = await pending;
    assert.ok(r.reply, "the ask resolved");
    assert.strictEqual(r.reply!.body, "four");
    assert.strictEqual(r.reply!.from, "beta-bob");
    assert.strictEqual(r.reply!.replyTo, r.sent.id);
  });

  it("a messages sent while the peer is offline is queued and delivered once, in order, when it returns", async () => {
    const { a, b, connect } = rig();
    const ids = [1, 2, 3].map((n) => sendMessage(a.ws, "zoo", "beta-bob", `m${n}`).id);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(readInbox(b.ws, "bob"), [], "nothing arrives while offline");
    await connect();
    const got = await waitFor(() => { const m = readInbox(b.ws, "bob"); return m.length === 3 ? m : false; }, 5000, "queued messages");
    assert.deepStrictEqual(got.map((m) => m.id), ids);
    assert.deepStrictEqual(got.map((m) => m.body), ["m1", "m2", "m3"]);
  });
  it("a message cancelled locally before it left is never delivered", async () => {
    const { a, b, connect } = rig();
    const keep = sendMessage(a.ws, "zoo", "beta-bob", "keep").id;
    const drop = sendMessage(a.ws, "zoo", "beta-bob", "drop").id;
    await new Promise((r) => setTimeout(r, 300));
    cancelRequest(a.ws, "zoo", drop, "changed my mind");
    await connect();
    await waitFor(() => readInbox(b.ws, "bob").length >= 1, 5000, "the kept message");
    await new Promise((r) => setTimeout(r, 400));
    assert.deepStrictEqual(readInbox(b.ws, "bob").map((m) => m.id), [keep], "the cancelled message did not cross");
  });



  it("does not resend after a restart, and the receiver ignores an id it already took", async () => {
    const { a, b, A, connect } = rig();
    await connect();
    const sent = sendMessage(a.ws, "zoo", "beta-bob", "once");
    await waitFor(() => readInbox(b.ws, "bob").length === 1, 5000, "first delivery");
    A.mirror.stop();
    const again = mirrorFor(a, A);
    again.start();
    again.linkUp("beta");
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(readInbox(b.ws, "bob").length, 1, "restart did not resend");
    const res = (await A.link!.call("message", { id: sent.id, from: "zoo", to: "bob", body: "once" })) as { duplicate?: boolean };
    assert.ok(res.duplicate, "a replayed id is acknowledged but not stored again");
    assert.strictEqual(readInbox(b.ws, "bob").length, 1);
  });

  it("never loops: a message that arrived over the mesh is not sent back", async () => {
    const { a, b, connect } = rig();
    await connect();
    sendMessage(a.ws, "zoo", "beta-bob", "ping");
    await waitFor(() => readInbox(b.ws, "bob").length === 1, 5000, "delivery");
    await new Promise((r) => setTimeout(r, 500));
    assert.strictEqual(allMessages(a.ws).filter((m) => m.body === "ping").length, 1);
    assert.strictEqual(allMessages(b.ws).filter((m) => m.body === "ping").length, 1);
  });
});

describe("mesh mirror: what a peer cannot do", () => {
  it("cannot speak as a local seat or as human: every sender is prefixed with its alias", async () => {
    const { b, A, connect } = rig();
    await connect();
    for (const from of ["human", "bob", "claude"]) {
      await A.link!.call("message", { id: `id-${from}-00000000`, from, to: "bob", body: `as ${from}` });
    }
    const got = readInbox(b.ws, "bob");
    assert.deepStrictEqual(got.map((m) => m.from).sort(), ["alpha-bob", "alpha-claude", "alpha-human"]);
  });

  it("cannot relay to a third peer through this workspace", async () => {
    const { b, A, connect } = rig();
    const c = node("gamma");
    pairDirectly(b, c);
    await connect();
    await assert.rejects(() => A.link!.call("message", { id: "relay-0000000001", from: "zoo", to: "gamma-x", body: "relay me" }), (e: unknown) => e instanceof MeshError && e.code === "bad_request" && /not relayed/.test(e.message));
    assert.strictEqual(allMessages(b.ws).length, 0);
  });

  it("is refused by the receiving workspace's own policy, and the sender is told", async () => {
    const { a, b, connect } = rig();
    fs.writeFileSync(path.join(b.ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead: "claude", workers: { files: "workspace-only" } }));
    await connect();
    const r = ask(a.ws, "zoo", "beta-bob", "please read /etc/hosts and summarise", 8000);
    const out = await r;
    assert.ok(out.reply, "the sender is answered instead of left waiting");
    assert.match(out.reply!.body, /REFUSED by workspace policy/);
    assert.strictEqual(readInbox(b.ws, "bob").length, 0, "nothing reached bob");
  });

  it("rejects malformed messages without storing anything", async () => {
    const { b, A, connect } = rig();
    await connect();
    for (const bad of [{}, { id: "x", from: "zoo", to: "bob", body: "x" }, { id: "good-id-00000001", from: "Zoo!", to: "bob", body: "x" }, { id: "good-id-00000002", from: "zoo", to: "bob", body: "" }, { id: "good-id-00000003", from: "zoo", to: "bob", body: "x", extra: 1 }, { id: "good-id-00000004", from: "zoo", to: "agent-bridge", body: "x" }]) {
      await assert.rejects(() => A.link!.call("message", bad), (e: unknown) => e instanceof MeshError && e.code === "bad_request");
    }
    assert.strictEqual(allMessages(b.ws).length, 0);
  });

  it("broadcasts cross only when BOTH sides opted in", async () => {
    const { a, b, connect } = rig();
    await connect();
    sendMessage(a.ws, "zoo", "*", "default: stays home");
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(allMessages(b.ws).length, 0, "not forwarded by default");

    const flag = (n: Node, on: boolean) => { const c = loadConfig(n.ws)!; saveConfig(n.ws, { ...c, peers: c.peers.map((p) => ({ ...p, forwardBroadcasts: on })) }); };
    flag(a, true);
    sendMessage(a.ws, "zoo", "*", "sender opted in only");
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(allMessages(b.ws).length, 0, "the receiver did not opt in, so it drops it");

    flag(b, true);
    sendMessage(a.ws, "zoo", "*", "both opted in");
    const got = await waitFor(() => allMessages(b.ws).find((m) => m.body === "both opted in"), 5000, "broadcast");
    assert.strictEqual(got.to, "*");
    assert.strictEqual(got.from, "alpha-zoo");
  });
});

describe("mesh mirror: bridge-generated replies", () => {
  it("a remote CANCELLED reply is attributed to the proxy seat so ask() resolves, and is not doubled when we cancelled it ourselves", async () => {
    const { a, b, B, connect } = rig();
    await connect();
    const sent = sendMessage(a.ws, "zoo", "beta-bob", "long task");
    await waitFor(() => readInbox(b.ws, "bob").length === 1, 5000, "delivery");
    // The remote owner cancels it on their side (alpha-zoo issued it; the human seat may cancel anything).
    cancelRequest(b.ws, "human", sent.id, "not needed");
    const reply = await waitFor(() => allMessages(a.ws).find((m) => m.replyTo === sent.id), 5000, "the cancelled reply at alpha");
    assert.strictEqual(reply.from, "beta-bob", "attributed to the seat the request was addressed to");
    assert.match(reply.body, /CANCELLED/);
    assert.match(reply.generatedBy ?? "", /mesh:beta/);
    void B;
  });

  it("a delivery refusal that waiting cannot cure notifies the sender and stops retrying", async () => {
    const { a, A, B, connect } = rig();
    // beta grants alpha nothing: the message op is forbidden by the caps check in the link.
    const [la, lb] = await linkPair(a, B.node, {}, { allow: () => false, handle: async () => null });
    A.link = la;
    B.link = lb;
    const sent = sendMessage(a.ws, "zoo", "beta-bob", "will be refused");
    A.mirror.linkUp("beta");
    const notice = await waitFor(() => allMessages(a.ws).find((m) => m.replyTo === sent.id && m.subject === "mesh"), 5000, "notice");
    assert.match(notice.body, /was not delivered/);
    assert.strictEqual(notice.from, "agent-bridge");
    void connect;
  });
});
