// v0.7.15 C (Addendum 2): unique permanent seat identity with a friendly
// name. A seat id (seat_<ulid>) is generated once at onboarding, never
// reused, never edited; a friendly name is the label people see and is
// renameable without breaking history; the bridge resolves a seat by id
// or by name, and an ambiguous name is refused with the list of matching
// ids, never guessed; list_agents shows both.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
// A workspace counts as set up once a host config names agent-bridge (the same fixture test/v189 uses).
function initWs(prefix: string): string {
  const ws = mkdtemp(prefix);
  fs.mkdirSync(path.join(ws, ".roo"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".roo", "mcp.json"), JSON.stringify({ mcpServers: { "agent-bridge": { command: "node", args: [], alwaysAllow: ["whoami", "send"] } } }));
  return ws;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mailboxPath = path.join(root, "extension", "mailbox.mjs");

describe("agent-bridge v0.7.15 C: unique seat identity with a friendly name", () => {
  let mb: any;
  before(async () => {
    assert.ok(fs.existsSync(mailboxPath), "run `npm run setup` first");
    mb = await import(pathToFileURL(mailboxPath).href);
  });

  it("the first heartbeat generates a permanent seat id; later heartbeats never change it", () => {
    const ws = initWs("ab-c1-");
    const a1 = mb.heartbeat(ws, "zoo");
    assert.match(a1.seatId, /^seat_[0-9A-Z]{26}$/, `the seat id is a prefixed ULID: ${a1.seatId}`);
    const a2 = mb.heartbeat(ws, "zoo", { inbox: "busy: request x" });
    assert.strictEqual(a2.seatId, a1.seatId, "the id is never regenerated");
    // Two seats never share an id.
    const b = mb.heartbeat(ws, "bob");
    assert.notStrictEqual(b.seatId, a1.seatId);
  });

  it("a friendly name is renameable without changing the id", () => {
    const ws = initWs("ab-c2-");
    const a1 = mb.heartbeat(ws, "zoo", { friendlyName: "MBP Zoo 1" });
    assert.strictEqual(a1.friendlyName, "MBP Zoo 1");
    const a2 = mb.heartbeat(ws, "zoo", { friendlyName: "Desk Zoo" });
    assert.strictEqual(a2.friendlyName, "Desk Zoo", "the label renamed");
    assert.strictEqual(a2.seatId, a1.seatId, "the id survived the rename");
  });

  it("list_agents shows both the name and the id", () => {
    const ws = initWs("ab-c3-");
    const a = mb.heartbeat(ws, "zoo", { friendlyName: "Air Zoo" });
    const list = mb.listAgents(ws);
    const zoo = list.find((x: any) => x.name === "zoo");
    assert.ok(zoo, "zoo is listed");
    assert.strictEqual(zoo.seatId, a.seatId, "list_agents carries the seat id");
    assert.strictEqual(zoo.friendlyName, "Air Zoo", "list_agents carries the friendly name");
  });

  it("resolveSeat accepts an id or a name; an ambiguous name is refused with the matching ids, never guessed", () => {
    const ws = initWs("ab-c4-");
    const zoo = mb.heartbeat(ws, "zoo");
    const claude = mb.heartbeat(ws, "claude");
    // By id.
    const byId = mb.resolveSeat(ws, zoo.seatId);
    assert.strictEqual(byId.name, "zoo");
    // By name.
    const byName = mb.resolveSeat(ws, "claude");
    assert.strictEqual(byName.seatId, claude.seatId);
    // An ambiguous friendly name: two seats share it.
    mb.heartbeat(ws, "zoo", { friendlyName: "Lead" });
    mb.heartbeat(ws, "claude", { friendlyName: "Lead" });
    assert.throws(() => mb.resolveSeat(ws, "Lead"), /ambiguous/i, "an ambiguous name is refused");
    try {
      mb.resolveSeat(ws, "Lead");
    } catch (e: any) {
      assert.match(e.message, /seat_/, "the refusal lists the matching ids");
    }
    // An unknown name.
    assert.throws(() => mb.resolveSeat(ws, "nobody"), /no seat matches/i);
  });
});
