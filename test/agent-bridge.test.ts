import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  sendMessage,
  readInbox,
  waitForMessages,
  ask,
  replyTo,
  listAgents,
  heartbeat,
  transcript,
  bridgeRoot,
  addressFor,
  deliveryFor,
  describeSeat,
  resolveHostIdentity,
} from "../server/src/mailbox.js";
import { ideFromCommand, extensionFromCommand, lastModelInTranscript } from "../server/src/host.js";

const tmpWs = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-"));

describe("agent-bridge mailbox (direct import)", () => {
  it("delivers a direct message only to its recipient, once", () => {
    const ws = tmpWs();
    sendMessage(ws, "claude", "zoo", "hello zoo");
    assert.strictEqual(readInbox(ws, "bob").length, 0);
    const got = readInbox(ws, "zoo", { ack: true });
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].body, "hello zoo");
    assert.strictEqual(got[0].from, "claude");
    assert.strictEqual(readInbox(ws, "zoo").length, 0, "acked messages are not re-delivered");
  });

  it("broadcast reaches everyone except the sender", () => {
    const ws = tmpWs();
    sendMessage(ws, "claude", "*", "all hands");
    assert.strictEqual(readInbox(ws, "zoo").length, 1);
    assert.strictEqual(readInbox(ws, "bob").length, 1);
    assert.strictEqual(readInbox(ws, "claude").length, 0);
  });

  it("rejects invalid names, self-sends and empty bodies", () => {
    const ws = tmpWs();
    assert.throws(() => sendMessage(ws, "../x", "zoo", "x"), /invalid sender/);
    assert.throws(() => sendMessage(ws, "claude", "Zoo Code", "x"), /invalid recipient/);
    assert.throws(() => sendMessage(ws, "claude", "claude", "x"), /yourself/);
    assert.throws(() => sendMessage(ws, "claude", "zoo", ""), /body/);
  });

  it("mailbox lives inside the workspace", () => {
    const ws = tmpWs();
    sendMessage(ws, "claude", "zoo", "x");
    assert.ok(bridgeRoot(ws).startsWith(ws));
    assert.ok(fs.existsSync(path.join(ws, ".agent-bridge", "messages")));
  });

  it("two workspaces have independent mailboxes", () => {
    const a = tmpWs();
    const b = tmpWs();
    sendMessage(a, "claude", "zoo", "only in a");
    assert.strictEqual(readInbox(b, "zoo").length, 0);
    assert.strictEqual(readInbox(a, "zoo").length, 1);
  });

  it("waitForMessages wakes promptly when a message arrives and returns [] on timeout", async () => {
    const ws = tmpWs();
    const t0 = Date.now();
    setTimeout(() => sendMessage(ws, "claude", "zoo", "late"), 200);
    const got = await waitForMessages(ws, "zoo", 5000);
    assert.strictEqual(got.length, 1);
    assert.ok(Date.now() - t0 < 1500, `woke in ${Date.now() - t0} ms`);
    assert.deepStrictEqual(await waitForMessages(ws, "bob", 300), []);
  });

  it("ask returns the linked reply; unrelated messages are left unread", async () => {
    const ws = tmpWs();
    const pending = ask(ws, "claude", "zoo", "2+2?", 5000);
    const req = (await waitForMessages(ws, "zoo", 5000))[0];
    sendMessage(ws, "zoo", "claude", "unrelated chatter");
    replyTo(ws, "zoo", req.id, "4");
    const { reply } = await pending;
    assert.ok(reply);
    assert.strictEqual(reply!.body, "4");
    assert.strictEqual(reply!.replyTo, req.id);
    assert.strictEqual(readInbox(ws, "claude").length, 1, "unrelated message still unread");
  });

  it("ask times out with reply null", async () => {
    const ws = tmpWs();
    const { reply } = await ask(ws, "claude", "zoo", "anyone?", 300);
    assert.strictEqual(reply, null);
  });

  it("ignores anything in agents/ that is not a seat record", () => {
    const ws = tmpWs();
    heartbeat(ws, "claude");
    fs.writeFileSync(path.join(ws, ".agent-bridge", "agents", "stray.json"), JSON.stringify(["id-1", "id-2"]));
    fs.writeFileSync(path.join(ws, ".agent-bridge", "agents", "nameless.json"), JSON.stringify({ pid: 1 }));
    assert.deepStrictEqual(listAgents(ws).map((a) => a.name), ["claude"], "a stray file must not crash or join the seat list");
  });

  it("lists agents and returns a chronological transcript", () => {
    const ws = tmpWs();
    sendMessage(ws, "claude", "zoo", "one");
    sendMessage(ws, "zoo", "claude", "two");
    assert.deepStrictEqual(listAgents(ws).map((a) => a.name), ["claude", "zoo"]);
    assert.deepStrictEqual(transcript(ws, 10).map((m) => m.body), ["one", "two"]);
  });
});

// --- End-to-end: two real MCP server processes over stdio ---
const SERVER = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../server/build/index.js");

function startServer(agent: string | null, ws: string, extraEnv: Record<string, string> = {}) {
  const args = agent === null ? [SERVER, "--workspace", ws] : [SERVER, "--agent", agent, "--workspace", ws];
  // Hermetic: a caller's own seat, model or Claude Code session would otherwise leak into every test seat.
  const { AGENT_BRIDGE_NAME: _n, AGENT_BRIDGE_LLM: _l, CLAUDE_CODE_SESSION_ID: _s, CLAUDE_CONFIG_DIR: _c, ...inherited } = process.env;
  const env = { ...inherited, ...extraEnv };
  const proc = spawn(process.execPath, args, { env }) as ChildProcessWithoutNullStreams;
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

describe("agent-bridge MCP servers (end-to-end over stdio)", () => {
  it("claude asks zoo and receives zoo's reply through two separate server processes", async () => {
    assert.ok(fs.existsSync(SERVER), "run `npm run setup` first");
    const ws = tmpWs();
    const claude = startServer("claude", ws);
    const zoo = startServer("zoo", ws);
    try {
      await claude.init();
      await zoo.init();
      const tools = await claude.rpc("tools/list", {});
      assert.deepStrictEqual(
        tools.result.tools.map((t: any) => t.name).sort(),
        ["ask", "discover", "list_agents", "read_inbox", "reply", "send", "transcript", "wait_for_messages", "whoami"]
      );
      const asking = claude.call("ask", { to: "zoo", body: "status?", timeoutSeconds: 10 });
      const inbox = await zoo.call("wait_for_messages", { timeoutSeconds: 10 });
      assert.strictEqual(inbox.data.messages.length, 1);
      assert.strictEqual(inbox.data.messages[0].from, "claude", "sender identity comes from the server process, not the caller");
      assert.strictEqual(inbox.data.messages[0].forYou, true, "a request sent to zoo is marked for zoo");
      assert.strictEqual(inbox.data.you.seat, "zoo", "every delivery says who the reader is");
      await zoo.call("reply", { messageId: inbox.data.messages[0].id, body: "all good" });
      const res = await asking;
      assert.strictEqual(res.data.reply.body, "all good");
      const bad = await claude.call("send", { to: "../etc", body: "x" });
      assert.strictEqual(bad.isError, true);
      const who = await claude.call("whoami", {});
      assert.strictEqual(who.data.agent, "claude");
    } finally {
      claude.proc.kill();
      zoo.proc.kill();
    }
  });
});

// --- Identity discovered from the MCP handshake, not a hardcoded flag ---
describe("agent-bridge seat discovery", () => {
  it("takes its seat from the extension that launched it, with no --agent", async () => {
    const ws = tmpWs();
    const a = startServer(null, ws);
    const b = startServer(null, ws);
    try {
      await a.init("Claude Code");
      await b.init("Zoo Code");
      const who = await a.call("whoami", {});
      assert.strictEqual(who.data.agent, "claude", "Claude Code takes the claude seat");
      assert.strictEqual(who.data.host.host, "claude-code");
      const whoB = await b.call("whoami", {});
      assert.strictEqual(whoB.data.agent, "zoo", "Zoo Code takes the zoo seat");

      // Two seats coexist in one workspace — the bug the shared .name file caused.
      const seats = whoB.data.agents.map((x: any) => x.name).sort();
      assert.deepStrictEqual(seats, ["claude", "zoo"]);

      // A seat keeps its name when the model behind it changes.
      await b.call("discover", { name: "zoo", llm: "claude-opus-5" });
      const after = await b.call("whoami", {});
      assert.strictEqual(after.data.agent, "zoo", "a different LLM does not rename the seat");
      const zooInfo = after.data.agents.find((x: any) => x.name === "zoo");
      assert.strictEqual(zooInfo.llm, "claude-opus-5");
      assert.strictEqual(zooInfo.host, "zoo-code", "host survives a later heartbeat");
    } finally {
      a.proc.kill();
      b.proc.kill();
    }
  });

  it("does not hand an unknown extension somebody else's seat, and records it", async () => {
    const ws = tmpWs();
    const known = startServer(null, ws);
    const unknown = startServer(null, ws);
    try {
      await known.init("Claude Code");
      await unknown.init("Gemini CLI");
      const who = await unknown.call("whoami", {});
      assert.strictEqual(who.data.agent, "gemini-cli", "unmapped client keeps its own slug");
      assert.strictEqual(who.data.host.derived, true);
      const seen = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "hosts-seen.json"), "utf8"));
      assert.strictEqual(seen["gemini-cli"].client, "Gemini CLI", "recorded so hosts.json can be filled in from fact");
    } finally {
      known.proc.kill();
      unknown.proc.kill();
    }
  });

  it("reports whether each registered seat is still running", async () => {
    const ws = tmpWs();
    const a = startServer(null, ws);
    await a.init("Claude Code");
    const gone = startServer(null, ws);
    await gone.init("Zoo Code");
    // The seat is taken on notifications/initialized, which has no response.
    // A later request on the same stream is processed after it, so this
    // confirms registration before the process is killed.
    assert.strictEqual((await gone.call("whoami", {})).data.agent, "zoo");
    const exited = new Promise((r) => gone.proc.once("exit", r));
    gone.proc.kill();
    await exited; // reaped, so its pid is genuinely gone rather than a zombie
    try {
      const who = await a.call("whoami", {});
      const byName = Object.fromEntries(who.data.agents.map((x: any) => [x.name, x]));
      assert.strictEqual(byName.claude.alive, true);
      assert.strictEqual(byName.zoo.alive, false, "a seat that left is offline, not absent");
    } finally {
      a.proc.kill();
    }
  });

  it("retires the handshake seat when a process renames itself", async () => {
    const ws = tmpWs();
    const a = startServer(null, ws);
    try {
      await a.init("Some Library");
      assert.strictEqual((await a.call("whoami", {})).data.agent, "some-library");
      await a.call("discover", { name: "bob" });
      const seats = (await a.call("whoami", {})).data.agents.map((x: any) => x.name);
      assert.deepStrictEqual(seats, ["bob"], "the old seat is gone, not listed alive beside the new one");
      const names = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "names.json"), "utf8"));
      assert.strictEqual(names["some-library"], "bob", "the rename is remembered for this host only");
    } finally {
      a.proc.kill();
    }
  });

  it("lets --agent override the discovered seat for a second agent on one host", async () => {
    const ws = tmpWs();
    const main = startServer(null, ws);
    const second = startServer("claude-reviewer", ws);
    try {
      await main.init("Claude Code");
      await second.init("Claude Code");
      assert.strictEqual((await main.call("whoami", {})).data.agent, "claude");
      assert.strictEqual((await second.call("whoami", {})).data.agent, "claude-reviewer");
    } finally {
      main.proc.kill();
      second.proc.kill();
    }
  });
});

// --- Routing: a message says who it is for, and the reader is told who it is ---
describe("agent-bridge addressing and identity", () => {
  it("marks a direct message for its recipient and a broadcast as information for everyone", () => {
    const ws = tmpWs();
    const direct = sendMessage(ws, "claude", "zoo", "apply CR-0001");
    const broadcast = sendMessage(ws, "claude", "*", "CR-0002 raised");
    assert.strictEqual(addressFor("zoo", direct).forYou, true);
    const b = addressFor("zoo", broadcast);
    assert.strictEqual(b.forYou, false, "a broadcast is never a request to one seat");
    assert.strictEqual(b.addressedTo, "all seats");
    assert.match(b.note, /information only/);
    const d = deliveryFor(ws, "zoo", readInbox(ws, "zoo"));
    assert.deepStrictEqual(d.messages.map((m) => m.forYou), [true, false]);
    assert.match(d.you.rule, /Act only as zoo/);
    assert.match(d.you.rule, /another seat's name/);
  });

  it("tells a seat what it is, and says so when the model is unknown", () => {
    assert.strictEqual(
      describeSeat({ name: "zoo", product: "Zoo Code", ide: "IBM Bob - Insiders", llm: "openai/glm-5-3", llmSource: "detected" }),
      "You are seat `zoo` on agent-bridge: Zoo Code running in IBM Bob - Insiders, model openai/glm-5-3 (detected by the bridge from the host)."
    );
    assert.match(describeSeat({ name: "bob", product: "IBM Bob" }), /model unknown/);
    assert.match(describeSeat({ name: "bob", llm: "claude-sonnet-4-5" }), /declared by the agent itself, not verified/);
  });

  it("never lets a model an agent declares replace one the bridge detected", () => {
    const ws = tmpWs();
    heartbeat(ws, "zoo", { llm: "openai/glm-5-3", llmSource: "detected" });
    heartbeat(ws, "zoo", { llm: "claude-opus-5", llmSource: "declared" });
    const zoo = listAgents(ws).find((a) => a.name === "zoo")!;
    assert.strictEqual(zoo.llm, "openai/glm-5-3");
    heartbeat(ws, "zoo", { llm: "openai/gpt-6-luna", llmSource: "detected" });
    assert.strictEqual(listAgents(ws).find((a) => a.name === "zoo")!.llm, "openai/gpt-6-luna", "a new detection does replace it");
    heartbeat(ws, "zoo", {});
    assert.strictEqual(listAgents(ws).find((a) => a.name === "zoo")!.llmSource, "detected", "a plain heartbeat keeps it");
  });

  it("recognises IBM Bob's agent, which introduces itself as the generic mcp-use library", () => {
    const ws = tmpWs();
    const inBob = resolveHostIdentity(bridgeRoot(ws), "mcp-use", "2.2.5", "IBM Bob - Insiders");
    assert.strictEqual(inBob.host, "ibm-bob");
    assert.strictEqual(inBob.name, "bob");
    assert.strictEqual(resolveHostIdentity(bridgeRoot(ws), "mcp-use", "2.2.5", "Visual Studio Code").host, "mcp-use",
      "outside IBM Bob, mcp-use is just a library and gets no one's seat");
  });

  it("reads the application and extension from the process tree", () => {
    const helper = "/Applications/IBM Bob - Insiders.app/Contents/Frameworks/IBM Bob - Insiders Helper (Plugin).app/Contents/MacOS/IBM Bob - Insiders Helper (Plugin) --type=utility";
    assert.strictEqual(ideFromCommand(helper), "IBM Bob - Insiders");
    assert.strictEqual(ideFromCommand("/usr/share/code/code --type=extensionHost"), "Visual Studio Code");
    assert.strictEqual(ideFromCommand("/usr/bin/node server.js"), undefined);
    assert.strictEqual(
      extensionFromCommand("/Users/x/.bobide-insiders/extensions/anthropic.claude-code-2.1.302-darwin-arm64/resources/native-binary/claude --verbose"),
      "anthropic.claude-code 2.1.302"
    );
  });

  it("takes Claude Code's model from the last API response, not from a tool's input", () => {
    const text = [
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5", content: [] } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "tool_use", input: { model: "opus" } }] } }),
    ].join("\n");
    assert.strictEqual(lastModelInTranscript(text), "claude-opus-5-5");
  });

  it("over MCP: reports the detected Claude Code model and marks a broadcast as not for the reader", async () => {
    const ws = tmpWs();
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "ab-claude-config-"));
    const session = "0f0e0d0c-1111-2222-3333-444455556666";
    fs.mkdirSync(path.join(config, "projects", "-some-project"), { recursive: true });
    fs.writeFileSync(path.join(config, "projects", "-some-project", `${session}.jsonl`),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5" } }) + "\n");
    const claude = startServer(null, ws, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: session });
    const zoo = startServer(null, ws, { AGENT_BRIDGE_LLM: "openai/glm-5-3" });
    try {
      await claude.init("claude-code");
      await zoo.init("Zoo Code");
      const who = await claude.call("whoami", {});
      assert.strictEqual(who.data.you.llm, "claude-opus-5-5");
      assert.strictEqual(who.data.you.llmSource, "detected");
      assert.strictEqual(who.data.you.product, "Claude Code");
      assert.match(who.data.you.summary, /You are seat `claude`/);
      await claude.call("send", { to: "*", body: "FYI: CR-0001 raised" });
      const inbox = await zoo.call("read_inbox", {});
      assert.strictEqual(inbox.data.messages[0].forYou, false);
      assert.strictEqual(inbox.data.you.llm, "openai/glm-5-3");
      assert.strictEqual(inbox.data.you.llmSource, "configured");
    } finally {
      claude.proc.kill();
      zoo.proc.kill();
    }
  });
});

// --- init writes portable workspace config ---
import { execFileSync } from "node:child_process";
describe("agent-bridge init", () => {
  it("writes Claude Code + Zoo config, hook, listen command and gitignore without clobbering existing config", () => {
    const ws = tmpWs();
    fs.writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const cli = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../cli/agent-bridge.mjs");
    execFileSync(process.execPath, [cli, "init", ws]);
    execFileSync(process.execPath, [cli, "init", ws]); // idempotent
    const claude = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok(claude.mcpServers.other, "existing server kept");
    assert.ok(!claude.mcpServers["agent-bridge"].args.includes("--agent"), "no hardcoded seat: identity comes from the handshake");
    const zoo = JSON.parse(fs.readFileSync(path.join(ws, ".roo", "mcp.json"), "utf8"));
    assert.ok(zoo.mcpServers["agent-bridge"].args.includes("${workspaceFolder}"));
    assert.strictEqual(zoo.mcpServers["agent-bridge"].timeout, 3600);
    const hooks = JSON.parse(fs.readFileSync(path.join(ws, ".claude", "settings.json"), "utf8")).hooks.SessionStart;
    assert.strictEqual(hooks.length, 1, "hook not duplicated on re-run");
    assert.ok(fs.existsSync(path.join(ws, ".roo", "commands", "listen.md")));
    const gi = fs.readFileSync(path.join(ws, ".gitignore"), "utf8");
    assert.strictEqual(gi.match(/\.agent-bridge\//g)?.length, 1);
  });
});
