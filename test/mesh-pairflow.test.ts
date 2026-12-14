// Mesh sub-task 9 (plan: mesh-plan.md): pairing over real sockets. One owner runs
// invite, the other accept; the code both read out must match; the first path to
// finish (LAN hint or the WAN topic) wins.
import { describe, it, after } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { node, workspace } from "./helpers/mesh.js";

import { loadConfig, updateConfig } from "../server/src/mesh/config.js";
import { decodeInvite } from "../server/src/mesh/pairing.js";
import { runAccept, startInvite, type PairIO } from "../server/src/mesh/pairflow.js";

const serverRequire = createRequire(new URL("../server/package.json", import.meta.url));
type Testnet = { bootstrap: string[]; destroy(): Promise<void> };
const createTestnet = (n: number): Promise<Testnet> => (serverRequire("hyperdht/testnet.js") as (n: number) => Promise<Testnet>)(n);

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
});

function io(seen: string[], answer: boolean | ((sas: string) => boolean) = true): PairIO {
  return {
    say: () => {},
    confirm: async (sas) => {
      seen.push(sas);
      return typeof answer === "function" ? answer(sas) : answer;
    },
  };
}

describe("mesh pairing flow", () => {
  it("pairs two workspaces over the LAN from an invite code, both seeing the same short code", async () => {
    const a = node("alpha");
    const b = node("beta");
    const seenA: string[] = [];
    const seenB: string[] = [];
    const inv = await startInvite(a.ws, io(seenA), { addresses: () => [], loopback: true, wan: false, caps: ["message"] });
    cleanups.push(() => inv.cancel());
    assert.match(inv.code, /^abm1\./);
    assert.ok(decodeInvite(inv.code).hints.length >= 1);
    const [pa, pb] = await Promise.all([inv.done, runAccept(b.ws, inv.code, io(seenB), { wan: false, timeoutMs: 20_000 })]);
    assert.strictEqual(pa.alias, "beta");
    assert.strictEqual(pb.alias, "alpha");
    assert.deepStrictEqual(seenA, seenB, "both owners were shown the same code");
    assert.match(seenA[0], /^\d{5}-\d{5}$/);
    const ca = loadConfig(a.ws)!.peers[0];
    const cb = loadConfig(b.ws)!.peers[0];
    assert.deepStrictEqual(ca.caps, ["message"], "the inviter chose what beta may ask it");
    assert.deepStrictEqual(cb.caps, ["message", "list_agents", "status"], "the accepter got the safe defaults");
    assert.strictEqual(ca.pairingSecret, cb.pairingSecret, "both derived the same pair secret");
    assert.ok(cb.lan && cb.lan.port === decodeInvite(inv.code).hints[0].port, "the accepter remembers the LAN address that worked");
  });

  it("pairs across the internet path alone (no LAN hints), over a local DHT", async () => {
    const net = await createTestnet(3);
    cleanups.push(() => net.destroy());
    const a = node("alpha");
    const b = node("beta");
    for (const n of [a, b]) updateConfig(n.ws, (c) => ({ ...c, wan: { enabled: true, bootstrap: (net.bootstrap as unknown as Array<{ host: string; port: number }>).map((b) => `${b.host}:${b.port}`) } }));
    const seenA: string[] = [];
    const seenB: string[] = [];
    const inv = await startInvite(a.ws, io(seenA), { addresses: () => [], loopback: false });
    cleanups.push(() => inv.cancel());
    assert.deepStrictEqual(decodeInvite(inv.code).hints, []);
    const [pa, pb] = await Promise.all([inv.done, runAccept(b.ws, inv.code, io(seenB), { timeoutMs: 40_000 })]);
    assert.strictEqual(pa.alias, "beta");
    assert.strictEqual(pb.alias, "alpha");
    assert.deepStrictEqual(seenA, seenB);
  });

  it("does not pair when either owner says the codes differ", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = await startInvite(a.ws, io([], false), { addresses: () => [], loopback: true, wan: false });
    cleanups.push(() => inv.cancel());
    inv.done.catch(() => {});
    await assert.rejects(() => runAccept(b.ws, inv.code, io([], true), { wan: false, timeoutMs: 20_000 }), /not confirmed/);
    assert.deepStrictEqual(loadConfig(a.ws)!.peers, []);
    assert.deepStrictEqual(loadConfig(b.ws)!.peers, []);
  });

  it("an invite is single use", async () => {
    const a = node("alpha");
    const b = node("beta");
    const c = node("gamma");
    const inv = await startInvite(a.ws, io([]), { addresses: () => [], loopback: true, wan: false });
    cleanups.push(() => inv.cancel());
    await Promise.all([inv.done, runAccept(b.ws, inv.code, io([]), { wan: false, timeoutMs: 20_000 })]);
    await assert.rejects(() => runAccept(c.ws, inv.code, io([]), { wan: false, timeoutMs: 3000 }), /could not reach/);
    assert.strictEqual(loadConfig(a.ws)!.peers.length, 1);
    assert.strictEqual(loadConfig(c.ws)!.peers.length, 0);
  });

  it("an expired invite is refused before anything is dialled, and a cancelled one stops listening", async () => {
    const a = node("alpha");
    const b = node("beta");
    const inv = await startInvite(a.ws, io([]), { addresses: () => [], loopback: true, wan: false });
    const expired = JSON.stringify({ ...decodeInvite(inv.code), exp: Date.now() - 1000 });
    const code = "abm1." + Buffer.from(expired).toString("base64url");
    await assert.rejects(() => runAccept(b.ws, code, io([]), { wan: false }), /expired/);
    inv.done.catch(() => {});
    await inv.cancel();
    await assert.rejects(() => runAccept(b.ws, inv.code, io([]), { wan: false, timeoutMs: 2500 }), /could not reach/);
  });

  it("refuses when this workspace has not been set up", async () => {
    const a = node("alpha");
    const bare = workspace();
    const inv = await startInvite(a.ws, io([]), { addresses: () => [], loopback: true, wan: false });
    cleanups.push(() => inv.cancel());
    await assert.rejects(() => runAccept(bare, inv.code, io([]), { wan: false }), /mesh init/);
  });
});
