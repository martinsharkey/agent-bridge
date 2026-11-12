// #145: discover cannot claim the human or lead seat, and cannot rename a
// bound seat. The human seat belongs to the owner's CLI alone — an MCP
// connection is never human, by any path (--agent, AGENT_BRIDGE_NAME,
// names.json or clientInfo). The policy lead's name may only be held by a
// seat already bound as that name (override or handshake). Once a seat is
// bound, discover returns the current registration with a note naming
// --agent instead of renaming. A refused claim writes nothing (no seat, no
// names.json, no retire) and is audited as a `discover-refused` event.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { auditFile } from "../server/src/mailbox.js";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../server/build/index.js");

// #57: a mailbox exists only where `init` ran; test workspaces carry the init marker.
function tmpWs(): string {
  const ws = mkdtemp("ab-145-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return ws;
}

/** A workspace whose policy names `lead` as the policy lead. */
function leadWs(lead: string): string {
  const ws = tmpWs();
  fs.writeFileSync(path.join(ws, ".agent-bridge", "policy.json"), JSON.stringify({ lead }));
  return ws;
}

function seatFile(ws: string, seat: string): string {
  return path.join(ws, ".agent-bridge", "agents", `${seat}.json`);
}

function startServer(agent: string | null, ws: string, extraEnv: Record<string, string> = {}) {
  const args = agent === null ? [SERVER, "--workspace", ws] : [SERVER, "--agent", agent, "--workspace", ws];
  // Hermetic: a caller's own seat, model or Claude Code session would otherwise leak into every test seat.
  const { AGENT_BRIDGE_NAME: _n, AGENT_BRIDGE_LLM: _l, CLAUDE_CODE_SESSION_ID: _s, CLAUDE_CONFIG_DIR: _c, ...inherited } = process.env;
  const env = { ...inherited, AGENT_BRIDGE_HOST_PROBE: "0", ...extraEnv };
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
};

/** The discover-refused audit entries in `ws`, parsed. */
function refusedAudits(ws: string): any[] {
  try {
    return fs
      .readFileSync(auditFile(ws), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "discover-refused");
  } catch {
    return [];
  }
}

describe("#145: discover authority — human, lead, and bound seats", () => {
  it("discover refuses the human seat: an error naming the owner's CLI, nothing written, audited", async () => {
    assert.ok(fs.existsSync(SERVER), "run `npm run setup` first");
    const ws = tmpWs();
    const worker = startServer("worker", ws);
    try {
      await worker.init();
      const r = await worker.call("discover", { name: "human" });
      assert.strictEqual(r.isError, true, `refused: ${JSON.stringify(r.data)}`);
      assert.match(r.data, /human/i, `the error names the seat: ${r.data}`);
      assert.match(r.data, /CLI/, `the error names the owner's CLI as the human path: ${r.data}`);
      // Nothing written: no human seat, the worker's own seat survives.
      assert.ok(!fs.existsSync(seatFile(ws, "human")), "no human seat record");
      const agents = await worker.call("list_agents", {});
      assert.ok(!agents.data.some((a: any) => a.name === "human"), "human is not listed");
      assert.ok(agents.data.some((a: any) => a.name === "worker"), "the worker seat survives the refused claim");
      // Audited.
      const audits = refusedAudits(ws);
      assert.strictEqual(audits.length, 1, `one discover-refused event: ${JSON.stringify(audits)}`);
      assert.strictEqual(audits[0].requested, "human");
      assert.strictEqual(audits[0].seat, "worker");
      assert.match(audits[0].reason, /human/i);
    } finally {
      worker.proc.kill();
    }
  }, 60000);

  it("discover refuses the policy lead's name from another seat: nothing written, audited", async () => {
    const ws = leadWs("boss");
    const worker = startServer("worker", ws);
    try {
      await worker.init();
      const r = await worker.call("discover", { name: "boss" });
      assert.strictEqual(r.isError, true, `refused: ${JSON.stringify(r.data)}`);
      assert.match(r.data, /lead/i, `the error names the lead: ${r.data}`);
      // Nothing written: no boss seat, no retire of the worker, names.json untouched by the claim.
      assert.ok(!fs.existsSync(seatFile(ws, "boss")), "no boss seat record");
      const who = await worker.call("whoami", {});
      assert.strictEqual(who.data.agent, "worker", "the seat is unchanged");
      assert.ok(fs.existsSync(seatFile(ws, "worker")), "the worker seat was not retired");
      const audits = refusedAudits(ws);
      assert.strictEqual(audits.length, 1, `one discover-refused event: ${JSON.stringify(audits)}`);
      assert.strictEqual(audits[0].requested, "boss");
      assert.strictEqual(audits[0].seat, "worker");
      assert.match(audits[0].reason, /lead/i);
    } finally {
      worker.proc.kill();
    }
  }, 60000);

  it("the lead's own seat may discover its own name (bound by the override)", async () => {
    const ws = leadWs("boss");
    const boss = startServer("boss", ws);
    try {
      await boss.init();
      const r = await boss.call("discover", { name: "boss" });
      assert.strictEqual(r.isError, false, `allowed: ${JSON.stringify(r.data)}`);
      assert.strictEqual(r.data.registered.name ?? r.data.registered.agent?.name ?? "boss", "boss", "the registration is the boss seat");
      const who = await boss.call("whoami", {});
      assert.strictEqual(who.data.agent, "boss");
    } finally {
      boss.proc.kill();
    }
  }, 60000);

  it("the lead's own seat may discover its own name (bound by the handshake, names.json)", async () => {
    const ws = leadWs("boss");
    // The host "test" (the client name the test init sends) used the boss seat last time.
    fs.writeFileSync(path.join(ws, ".agent-bridge", "names.json"), JSON.stringify({ test: "boss" }));
    const s = startServer(null, ws);
    try {
      await s.init();
      const who = await s.call("whoami", {});
      assert.strictEqual(who.data.agent, "boss", "the handshake rebinds the boss seat from names.json");
      const r = await s.call("discover", { name: "boss" });
      assert.strictEqual(r.isError, false, `allowed: ${JSON.stringify(r.data)}`);
    } finally {
      s.proc.kill();
    }
  }, 60000);

  it("a bound seat cannot be renamed: discover returns the current registration with a note naming --agent", async () => {
    const ws = tmpWs();
    const s = startServer(null, ws);
    try {
      await s.init();
      const before = await s.call("whoami", {});
      const bound = before.data.agent;
      assert.ok(bound && bound !== "", "the handshake bound a seat");
      const r = await s.call("discover", { name: "bob" });
      assert.strictEqual(r.isError, false, `not an error, a note: ${JSON.stringify(r.data)}`);
      const regName = r.data.registered.name ?? r.data.registered.agent?.name;
      assert.strictEqual(regName, bound, `the registration is still the bound seat, not bob`);
      assert.match(r.data.note ?? "", /--agent/, `the note names --agent: ${JSON.stringify(r.data)}`);
      const who = await s.call("whoami", {});
      assert.strictEqual(who.data.agent, bound, "the seat is unchanged");
      assert.ok(!fs.existsSync(seatFile(ws, "bob")), "no bob seat record");
      // names.json still maps this host to the bound seat, not to bob.
      const names = JSON.parse(fs.readFileSync(path.join(ws, ".agent-bridge", "names.json"), "utf8"));
      assert.ok(!Object.values(names).includes("bob"), `names.json untouched by the refused rename: ${JSON.stringify(names)}`);
    } finally {
      s.proc.kill();
    }
  }, 60000);

  it("an unbound server (no usable clientInfo) can still claim an ordinary seat", async () => {
    const ws = tmpWs();
    const s = startServer(null, ws);
    try {
      // clientInfo with an empty name: the handshake cannot bind, discover remains the fallback.
      await s.init("");
      const r = await s.call("discover", { name: "bob" });
      assert.strictEqual(r.isError, false, `allowed: ${JSON.stringify(r.data)}`);
      const who = await s.call("whoami", {});
      assert.strictEqual(who.data.agent, "bob");
      assert.ok(fs.existsSync(seatFile(ws, "bob")), "the bob seat record exists");
    } finally {
      s.proc.kill();
    }
  }, 60000);

  it("a refused discover writes no names.json entry and retires nothing", async () => {
    const ws = leadWs("boss");
    const worker = startServer("worker", ws);
    try {
      await worker.init();
      // A tool round-trip first, so the server has processed the initialized
      // notification and written names.json for the handshake-bound seat.
      const who = await worker.call("whoami", {});
      assert.strictEqual(who.data.agent, "worker");
      const namesPath = path.join(ws, ".agent-bridge", "names.json");
      const before = fs.readFileSync(namesPath, "utf8");
      await worker.call("discover", { name: "human" });
      await worker.call("discover", { name: "boss" });
      const after = fs.readFileSync(namesPath, "utf8");
      assert.strictEqual(after, before, "names.json is unchanged by refused claims");
      assert.ok(fs.existsSync(seatFile(ws, "worker")), "the worker seat was not retired");
      assert.strictEqual(refusedAudits(ws).length, 2, "both refusals are audited");
    } finally {
      worker.proc.kill();
    }
  }, 60000);

  it("AGENT_BRIDGE_NAME=human gives the MCP server no human seat", async () => {
    const ws = tmpWs();
    const s = startServer(null, ws, { AGENT_BRIDGE_NAME: "human" });
    try {
      await s.init();
      const who = await s.call("whoami", {});
      assert.strictEqual(who.isError, true, "no identity: the human override is refused for an MCP connection");
      assert.match(who.data, /human/i, `the error names the seat: ${who.data}`);
      assert.match(who.data, /CLI/, `the error names the owner's CLI as the human path: ${who.data}`);
      assert.ok(!fs.existsSync(seatFile(ws, "human")), "no human seat record");
      const agents = await s.call("list_agents", {});
      assert.ok(!agents.data.some((a: any) => a.name === "human"), "human is not listed");
      const namesPath = path.join(ws, ".agent-bridge", "names.json");
      if (fs.existsSync(namesPath)) {
        const names = JSON.parse(fs.readFileSync(namesPath, "utf8"));
        assert.ok(!Object.values(names).includes("human"), `names.json holds no human seat: ${JSON.stringify(names)}`);
      }
    } finally {
      s.proc.kill();
    }
  }, 60000);
});
