// Real processes: the shipped CLI pairs two workspaces, starts a gateway in each, and
// tools in one workspace reach the other. Nothing here is in-process except the
// assertions. Pairing goes over the LAN hint (WAN off), so it needs a private IPv4
// interface; a machine without one skips the pairing step.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort, waitFor, workspace } from "./helpers/mesh.js";
import { isPrivateV4, loadConfig } from "../server/src/mesh/config.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "agent-bridge.mjs");
const BUILD = path.join(path.dirname(CLI), "..", "server", "build", "mesh", "cli.js");
const privateAddress = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal && isPrivateV4(i.address))?.address;
const hasPrivate = privateAddress !== undefined;

interface Run {
  child: ChildProcessWithoutNullStreams;
  out: () => string;
  done: Promise<number>;
}

function run(ws: string, args: string[], env: Record<string, string> = {}): Run {
  const child = spawn(process.execPath, [CLI, "--workspace", ws, ...args], { env: { ...process.env, ...env } });
  let text = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (text += d));
  const done = new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? -1)));
  running.push(child);
  return { child, out: () => text, done };
}

const running: ChildProcessWithoutNullStreams[] = [];
const workspaces: string[] = [];

async function cli(ws: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const r = run(ws, args, env);
  const code = await r.done;
  return { code, out: r.out() };
}

// Gateways write their log as they stop, so they must be gone BEFORE the temp-dir hook
// removes the workspaces: the test body's finally block stops them; this is the backstop.
async function stopAll(): Promise<void> {
  for (const ws of workspaces) await cli(ws, ["mesh", "stop"]).catch(() => {});
  for (const c of running) if (c.exitCode === null) c.kill("SIGKILL");
}
after(stopAll);

describe("mesh end to end: the CLI and two gateway processes", { skip: !fs.existsSync(BUILD) ? "server/build is not built" : !hasPrivate ? "no private IPv4 interface to pair over" : false }, () => {
  it("pairs with matching codes, links, carries messages and remote tools, and enforces caps", { timeout: 120_000 }, async () => {
    const A = workspace("ab-e2e-a-");
    const B = workspace("ab-e2e-b-");
    workspaces.push(A, B);
    try {
      await scenario(A, B);
    } finally {
      await stopAll();
    }
  });
});

async function scenario(A: string, B: string): Promise<void> {
  const pa = await freePort();
  const pb = await freePort();
  for (const [ws, alias, port] of [[A, "alpha", pa], [B, "beta", pb]] as const) {
    assert.strictEqual((await cli(ws, ["mesh", "init", "--alias", alias, "--port", String(port)])).code, 0);
    assert.strictEqual((await cli(ws, ["mesh", "set", "wan.enabled", "false"])).code, 0);
  }

  // Pair: the two owners compare the code and both say yes.
  const inv = run(A, ["mesh", "invite", "--no-wan"]);
  const code = await waitFor(() => /expires:\s*\n\s*\n(\S+)\n/.exec(inv.out())?.[1], 15_000, "the invite code");
  const acc = run(B, ["mesh", "accept", code, "--no-wan"]);
  const sasOf = (r: Run) => /must read: (\S+(?: \S+)*)/.exec(r.out())?.[1]?.trim();
  const [sa, sb] = [await waitFor(() => sasOf(inv), 30_000, "alpha's code"), await waitFor(() => sasOf(acc), 30_000, "beta's code")];
  assert.strictEqual(sa, sb, "both screens show the same code");
  inv.child.stdin.write("y\n");
  acc.child.stdin.write("y\n");
  assert.strictEqual(await inv.done, 0, inv.out());
  assert.strictEqual(await acc.done, 0, acc.out());
  assert.deepStrictEqual(loadConfig(A)!.peers.map((p) => p.alias), ["beta"]);
  assert.deepStrictEqual(loadConfig(B)!.peers.map((p) => p.alias), ["alpha"]);
  assert.deepStrictEqual(loadConfig(A)!.peers[0].caps, ["message", "list_agents", "status"], "a new peer gets only the safe defaults");

  // Same machine: the listener is bound to the private interface, so dial that address.
  assert.strictEqual((await cli(A, ["mesh", "lan-address", "beta", `${privateAddress}:${pb}`])).code, 0);
  assert.strictEqual((await cli(B, ["mesh", "lan-address", "alpha", `${privateAddress}:${pa}`])).code, 0);
  for (const ws of [A, B]) assert.strictEqual((await cli(ws, ["mesh", "start", "--detach"])).code, 0);
  const linked = async (ws: string, alias: string) => {
    const s = JSON.parse((await cli(ws, ["mesh", "status", "--json"])).out) as { gateway: { links: Record<string, { state: string }> } | null };
    return s.gateway?.links[alias]?.state === "connected";
  };
  const end = Date.now() + 40_000;
  while (!((await linked(A, "beta")) && (await linked(B, "alpha")))) {
    assert.ok(Date.now() < end, `the two gateways linked\n--- alpha\n${(await cli(A, ["mesh", "logs", "25"])).out}\n--- beta\n${(await cli(B, ["mesh", "logs", "25"])).out}`);
    await new Promise((r) => setTimeout(r, 500));
  }

  // A message from alpha's seat zoo reaches beta's seat bob, from the proxy seat alpha-zoo.
  const sent = await cli(A, ["send", "beta-bob", "hello from alpha"], { AGENT_BRIDGE_NAME: "zoo" });
  assert.strictEqual(sent.code, 0, sent.out);
  const inbox = await waitFor(() => {
    let f: string[] = [];
    try {
      f = fs.readdirSync(path.join(B, ".agent-bridge", "messages")).filter((x) => x.endsWith(".json"));
    } catch {
      /* not created yet */
    }
    return f.length ? f.map((x) => JSON.parse(fs.readFileSync(path.join(B, ".agent-bridge", "messages", x), "utf8")) as { from: string; to: string; body: string; via?: string }) : undefined;
  }, 20_000, "the message at beta");
  assert.deepStrictEqual([inbox[0].from, inbox[0].to, inbox[0].body, inbox[0].via], ["alpha-zoo", "bob", "hello from alpha", "mesh:alpha"]);

  // A remote tool the peer may call by default works; one it may not call is refused.
  const status = await cli(A, ["--peer", "beta", "status"], { AGENT_BRIDGE_NAME: "zoo" });
  assert.strictEqual(status.code, 0, status.out);
  const denied = await cli(A, ["queue", "beta-bob"], { AGENT_BRIDGE_NAME: "zoo" });
  assert.notStrictEqual(denied.code, 0, "queue is not granted by default");
  assert.match(denied.out, /forbidden|not allowed|may not/i);

  // The owner of beta widens what alpha may ask; the gateway reads the change live.
  assert.strictEqual((await cli(B, ["mesh", "caps", "alpha", "all"])).code, 0);
  await new Promise((r) => setTimeout(r, 1500));
  const allowed = await cli(A, ["queue", "beta-bob"], { AGENT_BRIDGE_NAME: "zoo" });
  assert.doesNotMatch(allowed.out, /forbidden/i, allowed.out);

  // Doctor sees the mesh.
  const doc = await cli(A, ["doctor"]);
  const row = doc.out.split("\n").find((l) => /^\w+\s+mesh:/.test(l));
  assert.match(row ?? "(no mesh row)", /^OK\s+mesh: alias alpha; gateway pid \d+; links beta:connected/);

  // Revoke: beta stops being trusted and the link drops.
  assert.strictEqual((await cli(A, ["mesh", "revoke", "beta"])).code, 0);
  const gone = Date.now() + 20_000;
  while (await linked(B, "alpha")) {
    assert.ok(Date.now() < gone, "beta's link to the revoked workspace dropped");
    await new Promise((r) => setTimeout(r, 500));
  }
  for (const ws of [A, B]) assert.strictEqual((await cli(ws, ["mesh", "stop"])).code, 0);
}
