// Issue #175: v0.7.10 review follow-ups — reply holds (#140) and registry
// servers (#174). Lower-severity findings from the independent review of the
// v0.7.10 candidate (2026-11-05). Expected behaviour:
//   (a) A hold file names its pid AND its moment (`at`); a hold whose pid is
//       dead, or whose `at` is older than the deadline, is not a hold, and a
//       sweep removes stale hold files from .agent-bridge/waiting/<seat>/.
//   (b) holdReply writes ATOMICALLY (tmp file, then rename): a reader never
//       sees a half-written hold file.
//   (c) The MCP `ask` tool (mailbox.ask) holds the reply while it waits, so a
//       CLI `watch` on the same seat does not double-report the reply.
//   (d) checkRegistryServers reports a WARN when a registered entry's path
//       points at a file that does not exist (a missing runtime), and names
//       the host config(s) missing the entry — not just "any host has it".
//   (e) `doctor --fix` survives a host config with invalid JSON: the
//       registry-server writer is inside a try in runFix, so the fix ends
//       with a WARN, never an unhandled rejection.
//   (f) A non-string mcpId in a manifest is ignored by the writer exactly as
//       doctor ignores it (no WARN that --fix can never clear).
import { describe, it, after } from "node:test";
import assert from "node:assert";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { seedRuntime } from "./helpers/seed-runtime.js";
import { runDoctor } from "../server/src/doctor.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const src = (rel: string) => pathToFileURL(path.join(root, ...rel.split("/"))).href;

const mb: any = await import(src("server/src/mailbox.ts"));

const tmpWs = () => {
  const ws = mkdtemp("ab-175-");
  fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
  return ws;
};

// File-level registry of every child this file spawns: after() kills them all.
const everyChild = new Set<ChildProcess>();
const killHard = (p: ChildProcess) => {
  if (p.exitCode !== null) return;
  p.kill("SIGTERM");
  const grace = setTimeout(() => { if (p.exitCode === null) p.kill("SIGKILL"); }, 1500);
  grace.unref?.();
};
after(() => { for (const p of everyChild) killHard(p); });

const DEADLINE_MS = 15000;
function exitWithin(proc: ChildProcess, ms = DEADLINE_MS, label = "watch"): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killHard(proc);
      reject(new assert.AssertionError({ message: `${label} did not return within ${ms / 1000} s` }));
    }, ms);
    proc.on("exit", (c) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(c);
    });
  });
}

const envFor = (ws: string, seat = "claude") =>
  ({ ...process.env, AGENT_BRIDGE_NAME: seat, AGENT_BRIDGE_HOST_PROBE: "0", CLAUDE_PROJECT_DIR: ws }) as Record<string, string>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("#175: reply holds (#140)", () => {
  it("a hold with a dead pid is not held, and the sweep removes its file", () => {
    const ws = tmpWs();
    const dir = path.join(ws, ".agent-bridge", "waiting", "claude");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "dead-pid.json");
    // A pid that is dead (or owned by another user, EPERM-free): nothing
    // listens here. 999999999 is beyond most pid tables.
    fs.writeFileSync(file, JSON.stringify({ pid: 999999999, at: new Date().toISOString() }));
    assert.strictEqual(mb.replyHeldFor(ws, "claude", "dead-pid"), false, "a dead pid holds nothing");
    const removed = mb.sweepWaiting(ws);
    assert.ok(removed.includes(file), `the sweep removed the dead-pid hold file, got ${removed.join(", ")}`);
    assert.strictEqual(fs.existsSync(file), false, "the file is gone");
  });

  it("a hold older than the deadline is swept even with a live pid", () => {
    const ws = tmpWs();
    const dir = path.join(ws, ".agent-bridge", "waiting", "claude");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "stale.json");
    // Our own pid is alive, but the hold predates the deadline: pid reuse is
    // exactly the F7-forever case the review named.
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: old }));
    const removed = mb.sweepWaiting(ws);
    assert.ok(removed.includes(file), `the sweep removed the past-deadline hold file (live pid), got ${removed.join(", ")}`);
  });

  it("a hold records its waiter's timeout and expires with it, not after a week", () => {
    const ws = tmpWs();
    const file = mb.holdReply(ws, "claude", "timed-hold", 2000);
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(typeof rec.expiresAt === "number", "the hold records an expiry");
    assert.ok(rec.expiresAt - Date.now() <= 2000 + mb.HOLD_MARGIN_MS + 50, "the expiry is the timeout plus the margin");
    assert.strictEqual(mb.replyHeldFor(ws, "claude", "timed-hold"), true, "held while the waiter's timeout runs");
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), expiresAt: Date.now() - 1 }));
    assert.strictEqual(mb.replyHeldFor(ws, "claude", "timed-hold"), false, "a live pid does not hold past the waiter's own expiry");
    assert.ok(mb.sweepWaiting(ws).includes(file), "the sweep removes it");
  });

  it("an MCP ask sweeps stale holds before it writes its own", async () => {
    const ws = tmpWs();
    const stale = mb.holdReply(ws, "claude", "old-hold", 1);
    fs.writeFileSync(stale, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), expiresAt: Date.now() - 1 }));
    await mb.ask(ws, "claude", "zoo", "work", 200);
    assert.strictEqual(fs.existsSync(stale), false, "the stale hold file was swept by ask");
  });

  it("a hold with no finite timeout is refused", () => {
    const ws = tmpWs();
    assert.throws(() => mb.holdReply(ws, "claude", "no-timeout", Number.POSITIVE_INFINITY), /finite/);
    assert.throws(() => mb.holdReply(ws, "claude", "no-timeout", Number.NaN), /finite/);
    assert.throws(() => (mb.holdReply as any)(ws, "claude", "no-timeout"), /finite/);
  });

  it("a live, fresh hold survives the sweep", () => {
    const ws = tmpWs();
    const file = mb.holdReply(ws, "claude", "live-hold", 60_000);
    assert.ok(fs.existsSync(file), "the hold file exists");
    assert.strictEqual(mb.replyHeldFor(ws, "claude", "live-hold"), true, "our own live pid holds the reply");
    const removed = mb.sweepWaiting(ws);
    assert.ok(!removed.includes(file), "a fresh live hold is not swept");
    mb.releaseReply(ws, "claude", "live-hold");
    assert.strictEqual(fs.existsSync(file), false, "release removes it");
  });

  it("mailbox.ask holds its reply while it waits; watch stays quiet until the ask releases it", { timeout: 40000 }, async () => {
    const ws = tmpWs();
    const watcher = spawn(process.execPath, [cli, "--workspace", ws, "watch"], { env: envFor(ws) });
    everyChild.add(watcher);
    let stdout = "";
    watcher.stdout!.on("data", (d) => (stdout += d));
    watcher.stderr!.on("data", (d) => (stdout += d));
    await sleep(1500); // let the watcher start
    // The MCP ask path: mailbox.ask from THIS process (the MCP server's own
    // process in production), waiting for zoo's reply to ITS OWN request.
    const asking = mb.ask(ws, "claude", "zoo", "the work", 6000);
    await sleep(500); // the ask must hold the reply before it arrives
    // zoo answers the ask's own request while the ask is still waiting.
    const request = mb.readInbox(ws, "zoo").find((m) => m.body === "the work")!;
    mb.sendMessage(ws, "zoo", "claude", "done", { replyTo: request.id });
    const reply = await asking;
    assert.ok(reply.reply, "the ask got its reply");
    assert.strictEqual(reply.sent.id, reply.reply.replyTo, "the reply answers the ask's own request");
    // The watcher must NOT have exited on the reply while the ask held it.
    await sleep(2000);
    assert.strictEqual(watcher.exitCode, null, `watch did not report the reply the MCP ask held; stdout: ${stdout}`);
    killHard(watcher);
  });
});

describe("#175: registry servers (#174)", () => {
  /** A fixture workspace with a corpus and the source-library opt-in, inited. */
  function fixtureWs(prefix: string): string {
    const ws = mkdtemp(prefix);
    const dir = path.join(ws, "corpus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "doc.md"), "# Heading\n\nfixture body text\n");
    fs.writeFileSync(path.join(dir, "sources.json"), JSON.stringify({ sources: [{ id: "src-1", title: "Fixture Source", licence: "CC0-1.0", attribution: "Public domain", path: "doc.md" }] }));
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }] }));
    return ws;
  }

  it("doctor WARNs when the registered entry's path points at a missing runtime file", () => {
    const ws = fixtureWs("reg-175-path");
    const version = seedRuntime(ws);
    const r0 = spawnSyncOk(cli, ["init", ws, "--hosts", "claude-code"]);
    assert.strictEqual(r0, 0, "init succeeded");
    // Break the entry: point its args at a runtime folder that does not exist.
    const file = path.join(ws, ".mcp.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    const entry = (cfg.mcpServers ?? cfg.servers)["source-library"];
    entry.args = entry.args.map((a: string) => String(a).replace(`/runtime/${version}/`, "/runtime/0.0.0-does-not-exist/"));
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    const report = runDoctor(ws, { repo: root, workspaceFolders: [ws] });
    const check = report.checks.find((c) => c.name === "registry-servers")!;
    assert.ok(check, "a registry-servers check exists");
    assert.strictEqual(check.status, "WARN", `WARN on a missing runtime path, got ${check.status}: ${check.detail}`);
    assert.match(check.detail, /0\.0\.0-does-not-exist|missing/, "the WARN names the missing path");
  });

  it("doctor reports a stale entry and a missing registration together", () => {
    const ws = fixtureWs("reg-175-both");
    const version = seedRuntime(ws);
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ registry: [{ id: "source-library", roots: ["corpus"] }, "no-such-registry-server"] }));
    assert.strictEqual(spawnSyncOk(cli, ["init", ws, "--hosts", "claude-code"]), 0, "init succeeded");
    const file = path.join(ws, ".mcp.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    const entry = (cfg.mcpServers ?? cfg.servers)["source-library"];
    entry.args = entry.args.map((a: string) => String(a).replace(`/runtime/${version}/`, "/runtime/0.0.0-does-not-exist/"));
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    const check = runDoctor(ws, { repo: root, workspaceFolders: [ws] }).checks.find((c) => c.name === "registry-servers")!;
    assert.strictEqual(check.status, "WARN");
    assert.match(check.detail, /missing file/, "names the stale entry");
    assert.match(check.detail, /not registered[^;]*no-such-registry-server/, "names the missing registration too");
  });

  it("doctor --fix survives a host config with invalid JSON (no unhandled rejection)", { timeout: 60000 }, async () => {
    const ws = fixtureWs("reg-175-badjson");
    seedRuntime(ws);
    const r0 = spawnSyncOk(cli, ["init", ws, "--hosts", "claude-code"]);
    assert.strictEqual(r0, 0, "init succeeded");
    // Corrupt the host config the registry writer would merge into.
    fs.writeFileSync(path.join(ws, ".mcp.json"), "{ this is not json");
    const r = spawn(process.execPath, [cli, "--workspace", ws, "doctor", "--fix"], { env: { ...process.env } });
    everyChild.add(r);
    let out = "";
    r.stdout!.on("data", (d) => (out += d));
    r.stderr!.on("data", (d) => (out += d));
    const code = await exitWithin(r, 30000, "doctor --fix");
    assert.notStrictEqual(code, null, "doctor --fix exited (no hang, no unhandled rejection)");
    assert.ok(!/UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION/i.test(out), `no unhandled rejection, got:\n${out}`);
  });

  it("a non-string mcpId in a manifest is ignored by the writer like doctor ignores it", () => {
    const ws = fixtureWs("reg-175-mcpid");
    seedRuntime(ws);
    // A fake bridge HOME: each top-level folder of this tree (not the tree
    // itself, which fails when the test temp folder sits inside it) except
    // node_modules, .git, tmp and test, with the source-library manifest given
    // a non-string mcpId (a malformed manifest).
    const home = mkdtemp("reg-175-mcpid-home");
    const skipped = new Set(["node_modules", ".git", "tmp", "test"]);
    for (const name of fs.readdirSync(root)) {
      if (skipped.has(name)) continue;
      fs.cpSync(path.join(root, name), path.join(home, name), { recursive: true, filter: (src: string) => !src.split(path.sep).includes("node_modules") });
    }
    // The copied code resolves its packages through node_modules: link them
    // from the real tree (junctions on Windows need no admin rights).
    for (const rel of ["node_modules", path.join("extension", "node_modules"), path.join("server", "node_modules")]) {
      if (fs.existsSync(path.join(root, rel))) fs.symlinkSync(path.join(root, rel), path.join(home, rel), "junction");
    }
    const manifestPath = path.join(home, "registry", "source-library", "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.mcpId = 123; // non-string: doctor ignores it; the writer must too
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const r = spawnSyncRaw(cli, ["init", ws, "--hosts", "claude-code"], { AGENT_BRIDGE_HOME: home });
    const out = r.stdout + r.stderr;
    assert.strictEqual(r.status, 0, `init exits 0\n${out}`);
    assert.ok(!/could not be registered/.test(out), `a non-string mcpId is skipped silently (no WARN --fix can never clear), got:\n${out}`);
    // The entry is written under the manifest's own id (the fallback), so
    // doctor's check still finds it.
    const cfg = JSON.parse(fs.readFileSync(path.join(ws, ".mcp.json"), "utf8"));
    assert.ok((cfg.mcpServers ?? cfg.servers)["source-library"], "the entry is written under the id fallback");
  });
});

/** spawnSync wrapper returning only the exit code. */
function spawnSyncOk(cmd: string, args: string[], env: Record<string, string> = {}): number | null {
  const r = spawnSync(process.execPath, [cmd, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0) console.error(r.stdout, r.stderr);
  return r.status;
}

/** spawnSync wrapper returning status/stdout/stderr. */
function spawnSyncRaw(cmd: string, args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cmd, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
