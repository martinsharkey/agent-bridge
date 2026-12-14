import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { node, pairDirectly, workspace } from "./helpers/mesh.js";
import { initMesh } from "../server/src/mesh/admin.js";
import { configFile, defaultConfig, isLanHost, isPrivateV4, loadConfig, parseCaps, parseSubnet, proxyName, resolveProxy, validateConfig } from "../server/src/mesh/config.js";
import { checkMesh } from "../server/src/doctor.js";
import { meshRoute, meshSummary } from "../server/src/mesh/client.js";
import { meshCommand } from "../server/src/mesh/cli.js";

const base = () => JSON.parse(JSON.stringify(defaultConfig("alpha")));

describe("mesh config validation", () => {
  it("accepts the default config and refuses unknown keys anywhere", () => {
    assert.doesNotThrow(() => validateConfig(base()));
    for (const mutate of [
      (c: any) => (c.extra = 1),
      (c: any) => (c.lan.extra = 1),
      (c: any) => (c.wan.extra = 1),
    ]) {
      const c = base();
      mutate(c);
      assert.throws(() => validateConfig(c), /not (a )?known/);
    }
  });

  it("refuses a bad alias, port, subnet, bootstrap entry and caps list", () => {
    const cases: Array<[(c: any) => void, RegExp]> = [
      [(c) => (c.alias = "Alpha!"), /alias/],
      [(c) => (c.alias = "a".repeat(13)), /alias/],
      [(c) => (c.lan.port = 80), /port/],
      [(c) => (c.lan.port = 0), /port/],
      [(c) => (c.lan.subnets = ["8.8.8.0/24"]), /RFC1918/],
      [(c) => (c.lan.subnets = ["10.0.0.0/8"]), /prefix length/],
      [(c) => (c.wan.bootstrap = ["not a host"]), /host:port/],
    ];
    for (const [mutate, re] of cases) {
      const c = base();
      mutate(c);
      assert.throws(() => validateConfig(c), re);
    }
  });

  it("refuses duplicate, self-named and ambiguous peers, and unknown ops", () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const cfg = loadConfig(a.ws)!;
    const peer = cfg.peers[0];
    assert.throws(() => validateConfig({ ...cfg, peers: [peer, { ...peer }] }), /duplicate|already paired/);
    assert.throws(() => validateConfig({ ...cfg, peers: [{ ...peer, alias: "alpha" }] }), /own alias/);
    assert.throws(() => validateConfig({ ...cfg, peers: [{ ...peer, caps: ["delete_everything"] }] }), /caps/);
    assert.throws(() => validateConfig({ ...cfg, peers: [{ ...peer, lan: { host: "8.8.8.8", port: 4000 } }] }), /private or loopback/);
    assert.throws(() => validateConfig({ ...cfg, peers: [{ ...peer, pairingSecret: "AAAA" }] }), /pairingSecret/);
    assert.throws(() => validateConfig({ ...cfg, peers: [{ ...peer, fingerprint: "zz" }] }), /fingerprint/);
  });

  it("only RFC1918 and loopback count as LAN hosts", () => {
    for (const h of ["10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.0.9", "127.0.0.1"]) assert.ok(isLanHost(h), h);
    for (const h of ["8.8.8.8", "172.32.0.1", "192.169.0.1", "169.254.1.1", "0.0.0.0", "example.com", "::1"]) assert.ok(!isLanHost(h), h);
    assert.ok(!isPrivateV4("127.0.0.1"));
    assert.deepStrictEqual(parseSubnet("192.168.1.0/24"), { base: 0xc0a80100, len: 24 });
  });

  it("parses caps arguments strictly", () => {
    assert.deepStrictEqual(parseCaps("all"), ["*"]);
    assert.deepStrictEqual(parseCaps("none"), []);
    assert.deepStrictEqual(parseCaps("message, status,message"), ["message", "status"]);
    assert.throws(() => parseCaps("message,rm"), /not a mesh operation/);
  });

  it("proxy names cannot collide with human or the bridge, and resolve back", () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const cfg = loadConfig(a.ws)!;
    const peer = cfg.peers[0];
    assert.strictEqual(proxyName(peer, "zoo", "agent-bridge"), "beta-zoo");
    assert.strictEqual(proxyName(peer, "Zoo", "agent-bridge"), null);
    assert.deepStrictEqual(resolveProxy(cfg, "beta-zoo")?.seat, "zoo");
    assert.strictEqual(resolveProxy(cfg, "zoo"), null);
    assert.strictEqual(resolveProxy(cfg, "human"), null);
    const mapped = { ...cfg, peers: [{ ...peer, seats: { zoo: "human" } }] };
    assert.strictEqual(proxyName(mapped.peers[0], "zoo", "agent-bridge"), null, "a seat map cannot create the human seat");
  });

  it("writes the config and keys owner-only", () => {
    const ws = workspace();
    initMesh(ws, "alpha");
    const mode = (f: string) => fs.statSync(f).mode & 0o777;
    assert.strictEqual(mode(configFile(ws)), 0o600);
    for (const f of fs.readdirSync(path.dirname(configFile(ws)))) {
      const p = path.join(path.dirname(configFile(ws)), f);
      if (fs.statSync(p).isFile() && /key|identity/.test(f)) assert.strictEqual(mode(p), 0o600, f);
    }
  });
});

describe("mesh in doctor and status", () => {
  it("has no doctor row and no status section for a workspace that never set the mesh up", () => {
    const ws = workspace();
    assert.strictEqual(meshSummary(ws), undefined);
    assert.strictEqual(meshRoute(ws, "beta-zoo"), null);
  });

  it("fails on a corrupt config, warns for paired peers with no gateway, and reports links", () => {
    const a = node("alpha");
    const b = node("beta");
    assert.strictEqual(checkMesh(a.ws).status, "OK");
    pairDirectly(a, b);
    const w = checkMesh(a.ws);
    assert.strictEqual(w.status, "WARN");
    assert.match(w.fix ?? "", /mesh start/);
    assert.deepStrictEqual(meshSummary(a.ws), { alias: "alpha", enabled: true, gateway: "stopped", peers: [{ alias: "beta", state: "offline" }] });
    assert.deepStrictEqual(meshRoute(a.ws, "beta-zoo"), { alias: "beta", seat: "zoo" });
    fs.writeFileSync(configFile(a.ws), "{not json");
    const f = checkMesh(a.ws);
    assert.strictEqual(f.status, "FAIL");
    assert.match(f.fix ?? "", /mesh init/);
  });
});

describe("mesh CLI commands", () => {
  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, env: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), entry: "/nonexistent" } };
  };

  it("init is idempotent and status --json never prints a key or secret", async () => {
    const ws = workspace("ab-mesh-cli-");
    const c = capture();
    assert.strictEqual(await meshCommand(ws, ["init", "--alias", "alpha"], c.env), 0);
    assert.strictEqual(await meshCommand(ws, ["init"], c.env), 0);
    assert.match(c.out.join("\n"), /already set up/);
    const j = capture();
    assert.strictEqual(await meshCommand(ws, ["status", "--json"], j.env), 0);
    const text = j.out.join("\n");
    assert.strictEqual(JSON.parse(text).alias, "alpha");
    assert.doesNotMatch(text, /privateKey|pairingSecret|BEGIN/);
  });

  it("rejects bad input with a message and a non-zero exit, and unknown subcommands with usage", async () => {
    const ws = workspace("ab-mesh-cli-");
    const c = capture();
    assert.strictEqual(await meshCommand(ws, ["status"], c.env), 1, "no config yet");
    assert.strictEqual(await meshCommand(ws, ["init", "--alias", "Not Valid"], c.env), 1);
    assert.strictEqual(await meshCommand(ws, ["init", "--alias", "alpha"], c.env), 0);
    for (const bad of [["set", "lan.port", "80"], ["set", "nope", "x"], ["set", "wan.enabled", "maybe"], ["caps", "ghost", "all"], ["revoke", "ghost"], ["lan-address", "ghost", "8.8.8.8:1"], ["broadcasts", "ghost", "on"]]) {
      assert.strictEqual(await meshCommand(ws, bad, capture().env), 1, bad.join(" "));
    }
    assert.strictEqual(await meshCommand(ws, ["bogus"], c.env), 64);
    assert.match(c.err.join("\n"), /usage: agent-bridge mesh/);
  });

  it("the settings it writes survive validation and a peer's caps change is saved", async () => {
    const a = node("alpha");
    const b = node("beta");
    pairDirectly(a, b);
    const c = capture();
    assert.strictEqual(await meshCommand(a.ws, ["set", "lan.scan", "true"], c.env), 0);
    assert.strictEqual(await meshCommand(a.ws, ["caps", "beta", "message,status"], c.env), 0);
    assert.strictEqual(await meshCommand(a.ws, ["broadcasts", "beta", "on"], c.env), 0);
    assert.strictEqual(await meshCommand(a.ws, ["lan-address", "beta", "192.168.1.20:47821"], c.env), 0);
    const cfg = loadConfig(a.ws)!;
    assert.strictEqual(cfg.lan.scan, true);
    assert.deepStrictEqual(cfg.peers[0].caps, ["message", "status"]);
    assert.strictEqual(cfg.peers[0].forwardBroadcasts, true);
    assert.deepStrictEqual(cfg.peers[0].lan, { host: "192.168.1.20", port: 47821 });
    assert.strictEqual(await meshCommand(a.ws, ["revoke", "beta"], c.env), 0);
    assert.deepStrictEqual(loadConfig(a.ws)!.peers, []);
  });
});
