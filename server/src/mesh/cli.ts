/**
 * server/src/mesh/cli.ts
 *
 *   agent-bridge mesh init [--alias <name>] [--port <n>]
 *   agent-bridge mesh invite [--ttl <minutes>] [--caps <list>] [--no-wan] [--confirm <code>]
 *   agent-bridge mesh accept <invite> [--caps <list>] [--no-wan] [--confirm <code>]
 *   agent-bridge mesh peers | status [--json]
 *   agent-bridge mesh caps <alias> [all|none|<op>,<op>...]
 *   agent-bridge mesh broadcasts <alias> on|off
 *   agent-bridge mesh lan-address <alias> <host:port|none>
 *   agent-bridge mesh set <lan.enabled|lan.scan|lan.subnets|lan.port|wan.enabled|wan.bootstrap> <value>
 *   agent-bridge mesh revoke <alias>
 *   agent-bridge mesh start [--detach] | stop | logs [n]
 *
 * The CLI file (cli/agent-bridge.mjs) loads this module only for `mesh`, so the other
 * commands never load the mesh code.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { initMesh, listPeers, revokePeer, setEnabled, setPeerCaps, setPeerOption } from "./admin.js";
import { gatewayRunning } from "./client.js";
import { ALIAS_RE, isLanHost, loadConfig, parseCaps, parseSubnet, updateConfig, type MeshConfig } from "./config.js";
import { logFile, runGateway } from "./gateway.js";
import { assertPostQuantum, identityExists, loadIdentity } from "./identity.js";
import { runAccept, startInvite, type PairIO } from "./pairflow.js";

export interface CliEnv {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Absolute path of gateway-main.js, for `start --detach`. */
  entry: string;
  /** Ask the owner a question; tests inject this. */
  ask?: (question: string) => Promise<string>;
  /** Pairing network overrides (tests). */
  net?: { addresses?: () => Array<{ address: string }>; loopback?: boolean };
}

const groups = (hex: string, n = 24): string => (hex.slice(0, n).match(/.{1,4}/g) ?? []).join(" ");

function flag(args: string[], name: string, takesValue: true): string | undefined;
function flag(args: string[], name: string, takesValue: false): boolean;
function flag(args: string[], name: string, takesValue: boolean): string | boolean | undefined {
  const i = args.indexOf(name);
  if (i < 0) return takesValue ? undefined : false;
  if (!takesValue) {
    args.splice(i, 1);
    return true;
  }
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
  args.splice(i, 2);
  return v;
}

function defaultAlias(ws: string): string {
  const a = path.basename(ws).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 12).replace(/-+$/g, "");
  return ALIAS_RE.test(a) ? a : "";
}

function need(cfg: MeshConfig | null): MeshConfig {
  if (!cfg) throw new Error("this workspace has no mesh config; run `agent-bridge mesh init` first");
  return cfg;
}

/** Run one mesh command; resolves with the process exit code. */
export async function meshCommand(ws: string, argv: string[], env: CliEnv): Promise<number> {
  const args = [...argv];
  const sub = args.shift();
  try {
    switch (sub) {
      case "init": return init(ws, args, env);
      case "invite": return await invite(ws, args, env);
      case "accept": return await accept(ws, args, env);
      case "peers": return peers(ws, env);
      case "status": return status(ws, args, env);
      case "caps": return caps(ws, args, env);
      case "broadcasts": return broadcasts(ws, args, env);
      case "lan-address": return lanAddress(ws, args, env);
      case "set": return set(ws, args, env);
      case "revoke": return revoke(ws, args, env);
      case "start": return await start(ws, args, env);
      case "stop": return await stop(ws, env);
      case "logs": return logs(ws, args, env);
      default:
        env.err("usage: agent-bridge mesh init [--alias <name>] | invite | accept <invite> | peers | status [--json] | caps <alias> [list] | broadcasts <alias> on|off | lan-address <alias> <host:port|none> | set <key> <value> | revoke <alias> | start [--detach] | stop | logs [n]");
        return 64;
    }
  } catch (e) {
    env.err(`agent-bridge mesh: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function init(ws: string, args: string[], env: CliEnv): number {
  const alias = flag(args, "--alias", true) ?? loadConfig(ws)?.alias ?? defaultAlias(ws);
  const port = flag(args, "--port", true);
  if (!alias) throw new Error("could not derive an alias from the folder name; pass --alias <name> (lowercase letters, digits and dashes, up to 12 characters)");
  const r = initMesh(ws, alias, port ? { port: Number(port) } : {});
  env.out(`${r.created ? "Mesh set up" : "Mesh already set up"} for this workspace as "${r.config.alias}".`);
  env.out(`Identity fingerprint: ${groups(r.identity.fingerprint, 48)}`);
  env.out("The mesh is not running. Pair with another workspace (`agent-bridge mesh invite` here, `agent-bridge mesh accept <invite>` there), then `agent-bridge mesh start`.");
  return 0;
}

function pairIO(env: CliEnv, flags: { confirm?: string }): PairIO {
  return {
    say: (l) => env.err(l),
    confirm: async (sas, other) => {
      env.out(`\nPairing with "${other.alias}" (key ${groups(other.fingerprint, 16)}).`);
      env.out(`The code on BOTH screens must read: ${sas}\n`);
      if (flags.confirm !== undefined) {
        const ok = flags.confirm === sas;
        env.out(ok ? "Code matches (confirmed with --confirm)." : "Code does NOT match the --confirm value; refusing.");
        return ok;
      }
      const ask = env.ask ?? promptTty;
      const a = await ask("Does the other screen show exactly this code? [y/N] ");
      return /^y(es)?$/i.test(a.trim());
    },
  };
}

/** One line from the owner. End of input (nobody there to answer) counts as "no". */
async function promptTty(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => {
      rl.once("close", () => resolve(""));
      rl.question(q).then(resolve, () => resolve(""));
    });
  } finally {
    rl.close();
  }
}

function afterPairing(ws: string, peerAlias: string, env: CliEnv): void {
  setEnabled(ws, true);
  const p = listPeers(ws).find((x) => x.alias === peerAlias);
  env.out(`Paired with "${peerAlias}". It may ask this workspace to: ${p ? p.caps.join(", ") || "nothing" : "?"}.`);
  env.out(`Change that with \`agent-bridge mesh caps ${peerAlias} <list>\`. Start the mesh with \`agent-bridge mesh start\` (it is not running yet unless you started it).`);
}

async function invite(ws: string, args: string[], env: CliEnv): Promise<number> {
  const ttl = flag(args, "--ttl", true);
  const capsArg = flag(args, "--caps", true);
  const noWan = flag(args, "--no-wan", false);
  const confirm = flag(args, "--confirm", true);
  const inv = await startInvite(ws, pairIO(env, { confirm }), {
    ...(ttl ? { ttlMs: Number(ttl) * 60_000 } : {}),
    ...(capsArg !== undefined ? { caps: parseCaps(capsArg) } : {}),
    ...(noWan ? { wan: false } : {}),
    ...(env.net ?? {}),
  });
  env.out("Give this invite to the other owner over a channel you trust. It works once and expires:");
  env.out(`\n${inv.code}\n`);
  env.out("Waiting for them to run `agent-bridge mesh accept <invite>` ... (Ctrl-C to cancel)");
  const onSig = () => void inv.cancel();
  process.once("SIGINT", onSig);
  try {
    const peer = await inv.done;
    afterPairing(ws, peer.alias, env);
    return 0;
  } finally {
    process.removeListener("SIGINT", onSig);
  }
}

async function accept(ws: string, args: string[], env: CliEnv): Promise<number> {
  const capsArg = flag(args, "--caps", true);
  const noWan = flag(args, "--no-wan", false);
  const confirm = flag(args, "--confirm", true);
  const code = args[0];
  if (!code) throw new Error("usage: agent-bridge mesh accept <invite>");
  env.out("Looking for the inviting workspace ...");
  const peer = await runAccept(ws, code, pairIO(env, { confirm }), { ...(capsArg !== undefined ? { caps: parseCaps(capsArg) } : {}), ...(noWan ? { wan: false } : {}) });
  afterPairing(ws, peer.alias, env);
  return 0;
}

function peers(ws: string, env: CliEnv): number {
  const list = listPeers(ws);
  if (list.length === 0) env.out("No peers. Pair one with `agent-bridge mesh invite` / `accept`.");
  const gw = gatewayRunning(ws);
  for (const p of list) {
    const link = gw?.links[p.alias];
    env.out(`${p.alias}  key ${groups(p.fingerprint, 16)}  ${link ? `${link.state}${link.via ? ` (${link.via})` : ""}` : gw ? "unknown" : "gateway not running"}`);
    env.out(`    may ask this workspace to: ${p.caps.join(", ") || "nothing"}${p.forwardBroadcasts ? "   [forwards broadcasts]" : ""}`);
  }
  return 0;
}

function status(ws: string, args: string[], env: CliEnv): number {
  const json = flag(args, "--json", false);
  const cfg = need(loadConfig(ws));
  const gw = gatewayRunning(ws);
  const fingerprint = identityExists(ws) ? loadIdentity(ws).fingerprint : undefined;
  if (json) {
    env.out(JSON.stringify({ alias: cfg.alias, fingerprint, enabled: cfg.enabled, lan: cfg.lan, wan: cfg.wan, gateway: gw ? { pid: gw.pid, since: gw.startedAt, links: gw.links, pending: gw.pending } : null, peers: cfg.peers.map((p) => ({ alias: p.alias, fingerprint: p.fingerprint, caps: p.caps, forwardBroadcasts: !!p.forwardBroadcasts })) }, null, 2));
    return 0;
  }
  env.out(`alias ${cfg.alias}  ${cfg.enabled ? "enabled" : "switched off"}  gateway ${gw ? `running (pid ${gw.pid}, since ${gw.startedAt})` : "not running"}`);
  if (fingerprint) env.out(`fingerprint ${groups(fingerprint, 48)}`);
  env.out(`LAN ${cfg.lan.enabled ? `on (port ${cfg.lan.port}${cfg.lan.scan ? ", scanning" : ""})` : "off"}   WAN ${cfg.wan.enabled ? `on (${cfg.wan.bootstrap.length ? cfg.wan.bootstrap.join(", ") : "public DHT"})` : "off"}`);
  return peers(ws, env);
}

function caps(ws: string, args: string[], env: CliEnv): number {
  const [alias, list] = args;
  if (!alias) throw new Error("usage: agent-bridge mesh caps <alias> [all|none|<op>,<op>...]");
  const p = list === undefined ? listPeers(ws).find((x) => x.alias === alias) : setPeerCaps(ws, alias, list);
  if (!p) throw new Error(`no peer called "${alias}"`);
  env.out(`${alias} may ask this workspace to: ${p.caps.join(", ") || "nothing"}`);
  return 0;
}

function broadcasts(ws: string, args: string[], env: CliEnv): number {
  const [alias, v] = args;
  if (!alias || (v !== "on" && v !== "off")) throw new Error("usage: agent-bridge mesh broadcasts <alias> on|off");
  setPeerOption(ws, alias, "forwardBroadcasts", v === "on");
  env.out(`Broadcasts from this workspace are ${v === "on" ? "now" : "no longer"} sent to ${alias}. They reach its seats only if ${alias} also turns this on for us.`);
  return 0;
}

function lanAddress(ws: string, args: string[], env: CliEnv): number {
  const [alias, addr] = args;
  if (!alias || !addr) throw new Error("usage: agent-bridge mesh lan-address <alias> <host:port|none>");
  let lan: { host: string; port: number } | undefined;
  if (addr !== "none") {
    const m = /^([0-9.]+):(\d{1,5})$/.exec(addr);
    if (!m || !isLanHost(m[1])) throw new Error("the address must be a private IPv4 address and port, e.g. 192.168.1.20:47821");
    lan = { host: m[1], port: Number(m[2]) };
  }
  updateConfig(ws, (c) => {
    if (!c.peers.some((p) => p.alias === alias)) throw new Error(`no peer called "${alias}"`);
    return { ...c, peers: c.peers.map((p) => (p.alias === alias ? ((({ lan: _drop, ...rest }) => (lan ? { ...rest, lan } : rest))(p)) : p)) };
  });
  env.out(lan ? `${alias} will be dialled at ${addr}.` : `${alias} has no fixed LAN address.`);
  return 0;
}

function set(ws: string, args: string[], env: CliEnv): number {
  const [key, value] = args;
  if (!key || value === undefined) throw new Error("usage: agent-bridge mesh set <lan.enabled|lan.scan|lan.subnets|lan.port|wan.enabled|wan.bootstrap> <value>");
  const bool = (v: string) => {
    if (v !== "true" && v !== "false") throw new Error(`${key} takes true or false`);
    return v === "true";
  };
  const list = (v: string) => (v === "none" || v === "" ? [] : v.split(",").map((s) => s.trim()));
  updateConfig(ws, (c) => {
    switch (key) {
      case "lan.enabled": return { ...c, lan: { ...c.lan, enabled: bool(value) } };
      case "lan.scan": return { ...c, lan: { ...c.lan, scan: bool(value) } };
      case "lan.subnets": { const s = list(value); s.forEach(parseSubnet); return { ...c, lan: { ...c.lan, subnets: s } }; }
      case "lan.port": return { ...c, lan: { ...c.lan, port: Number(value) } };
      case "wan.enabled": return { ...c, wan: { ...c.wan, enabled: bool(value) } };
      case "wan.bootstrap": return { ...c, wan: { ...c.wan, bootstrap: list(value) } };
      default: throw new Error(`unknown setting "${key}"`);
    }
  });
  env.out(`${key} = ${value}. Transport settings apply the next time the gateway starts.`);
  return 0;
}

function revoke(ws: string, args: string[], env: CliEnv): number {
  const alias = args[0];
  if (!alias) throw new Error("usage: agent-bridge mesh revoke <alias>");
  revokePeer(ws, alias);
  env.out(`"${alias}" is no longer trusted; its link is dropped within a few seconds and its seats go stale here. Messages still waiting for it are not sent.`);
  return 0;
}

async function start(ws: string, args: string[], env: CliEnv): Promise<number> {
  const detach = flag(args, "--detach", false) || flag(args, "-d", false);
  assertPostQuantum(); // fail closed, before anything is switched on
  need(loadConfig(ws));
  const running = gatewayRunning(ws);
  if (running) {
    env.out(`The mesh gateway is already running (pid ${running.pid}).`);
    return 0;
  }
  setEnabled(ws, true);
  if (!detach) {
    env.out("Mesh gateway running. Ctrl-C stops it.");
    await runGateway(ws, { echo: true });
    return 0;
  }
  const child = spawn(process.execPath, [env.entry, "--workspace", ws], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const g = gatewayRunning(ws);
    if (g) {
      env.out(`The mesh gateway is running in the background (pid ${g.pid}). Stop it with \`agent-bridge mesh stop\`; read it with \`agent-bridge mesh logs\`.`);
      return 0;
    }
  }
  env.err("The gateway did not start. See `agent-bridge mesh logs`.");
  return 1;
}

async function stop(ws: string, env: CliEnv): Promise<number> {
  const g = gatewayRunning(ws);
  if (!g) {
    env.out("The mesh gateway is not running.");
    return 0;
  }
  process.kill(g.pid, "SIGTERM");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!gatewayRunning(ws)) {
      env.out("The mesh gateway stopped.");
      return 0;
    }
  }
  env.err(`The gateway (pid ${g.pid}) did not stop within 6 seconds.`);
  return 1;
}

function logs(ws: string, args: string[], env: CliEnv): number {
  const n = Math.max(1, Math.min(Number(args[0] ?? 40) || 40, 1000));
  let text = "";
  try {
    text = fs.readFileSync(logFile(ws), "utf8");
  } catch {
    env.out("No gateway log yet.");
    return 0;
  }
  env.out(text.split("\n").filter(Boolean).slice(-n).join("\n"));
  return 0;
}
