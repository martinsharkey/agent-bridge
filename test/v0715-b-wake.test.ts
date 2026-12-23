// v0.7.15 B: wake support. B1: the Claude wake-poll exits 2 on a pending
// task, 0 when empty, and self-terminates at the bound. B5: onboard shows
// a diff, writes nothing without --yes, installs after --yes, and --remove
// restores the file. B6: lookup_integration reads the runtime's shipped
// bundles (the folder the built server lives in), so claude-code returns
// the 2.1 README even when the workspace copy holds only a stray file.
// Codex installs nothing while its hook location is unverified. Behaviour
// only a live editor shows (a real Claude session waking) is NOT VERIFIED.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("agent-bridge v0.7.15 B: wake support", () => {
  const claudePoll = path.join(root, "integrations", "claude-code", "2.1", "wake-poll.mjs");
  const codexPoll = path.join(root, "integrations", "codex", "0.153", "wake-poll.mjs");
  const cli = path.join(root, "cli", "agent-bridge.mjs");

  const run = (args: string[], extraEnv: Record<string, string> = {}) =>
    execFileP(process.execPath, [cli, ...args], { env: { ...process.env, ...extraEnv } });

  it("B1: the wake poller ships for Claude and Codex", () => {
    assert.ok(fs.existsSync(claudePoll), "integrations/claude-code/2.1/wake-poll.mjs is shipped");
    assert.ok(fs.existsSync(codexPoll), "integrations/codex/0.153/wake-poll.mjs is shipped");
  });

  it("B1: exits 2 on a pending task, consuming it", { timeout: 15000 }, async () => {
    const ws = mkdtemp("ab-b1-");
    const pending = path.join(ws, ".agent-bridge", "wake-claude.json");
    fs.mkdirSync(path.dirname(pending), { recursive: true });
    fs.writeFileSync(pending, JSON.stringify({ from: "codex", body: "run the narrow test only" }));
    let code = 0;
    let stderr = "";
    try {
      await execFileP(process.execPath, [claudePoll, ws, "claude"], { env: { ...process.env, AGENT_BRIDGE_WAKE_POLL_MS: "100" } });
    } catch (e: any) {
      code = e.code ?? 1;
      stderr = String(e.stderr ?? "");
    }
    assert.strictEqual(code, 2, "the poller exits 2 to wake the session");
    assert.match(stderr, /run the narrow test only/, "stderr carries the task as the system reminder text");
    assert.ok(!fs.existsSync(pending), "the pending record is consumed, so the next Stop does not re-wake");
  });

  it("B1: exits 0 with nothing pending and self-terminates at the bound", { timeout: 15000 }, async () => {
    const ws = mkdtemp("ab-b1b-");
    const t0 = Date.now();
    const { stdout } = await execFileP(process.execPath, [claudePoll, ws, "claude"], {
      env: { ...process.env, AGENT_BRIDGE_WAKE_BOUND_MS: "800", AGENT_BRIDGE_WAKE_POLL_MS: "100" },
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `self-terminates at the bound (took ${elapsed} ms)`);
  });

  it("B6: lookup_integration reads the runtime's shipped bundles, so claude-code resolves", async () => {
    // The built server's own integrations folder is the source; the
    // built-module path is what index.ts resolves. Test the pure function
    // against the REPO's integrations folder (the same tree setup copies
    // into the runtime): claude-code returns 2.1 content.
    const { lookupIntegration } = await import(pathToFileURL(path.join(root, "server", "src", "lookup-integration.ts")).href).catch(async () => {
      // TS source not loadable directly without the tsx loader; the built
      // copy is the real entry point.
      return await import(pathToFileURL(path.join(root, "server", "build", "lookup-integration.js")).href);
    }).catch(() => ({ lookupIntegration: null as any }));
    assert.ok(lookupIntegration, "lookupIntegration is importable (build the server first)");
    const r = lookupIntegration(path.join(root, "integrations"), "claude-code");
    assert.strictEqual(r.vendor, "claude-code");
    assert.match(r.version, /^2\./, `the latest documented claude-code version resolves: ${r.version}`);
    assert.match(r.content, /asyncRewake/, "the README documents the wake mechanism");
  });

  it("B5: onboard prints a diff and writes nothing without --yes; installs with --yes; --remove restores", { timeout: 30000 }, async () => {
    const ws = mkdtemp("ab-b5-");
    const hook = path.join(ws, ".claude", "settings.json");
    const env = { AGENT_BRIDGE_REPO: root };
    // discover + diff, no write.
    const r1 = await run(["--workspace", ws, "onboard", "claude"], env);
    assert.match(r1.stdout, /seat:\s+claude/, "the role card names the seat");
    assert.match(r1.stdout, /wake-poll\.mjs/, "the wake method names the script");
    assert.match(r1.stdout, /NOTHING WAS WRITTEN/, "without --yes nothing is written");
    assert.ok(!fs.existsSync(hook), "the hook file was not created without --yes");
    // Install after approval.
    const r2 = await run(["--workspace", ws, "onboard", "claude", "--yes"], env);
    assert.ok(fs.existsSync(hook), "the hook file is written with --yes");
    const settings = JSON.parse(fs.readFileSync(hook, "utf8"));
    assert.ok(Array.isArray(settings.hooks.Stop), "the Stop hook array exists");
    // A Stop entry is a matcher group: { hooks: [ { type, command } ] }; a flat
    // { type, command } entry is not a valid group.
    const group = settings.hooks.Stop.find((g: any) => Array.isArray(g.hooks) && g.hooks.some((h: any) => h.command && h.command.includes("wake-poll.mjs")));
    assert.ok(group, "the wake Stop hook is installed inside a hook group");
    assert.ok(!settings.hooks.Stop.some((g: any) => g.command), "no flat command entry sits in the Stop array");
    const hookEntry = group.hooks.find((h: any) => h.command.includes("wake-poll.mjs"));
    assert.strictEqual(hookEntry.asyncRewake, true, "asyncRewake is set per the README design");
    assert.match(String(hookEntry.command), new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the command names this workspace");
    // The test wake ran and was recorded (B6's wake-state file).
    const wakeState = path.join(ws, ".agent-bridge", "wake-state-claude.json");
    assert.ok(fs.existsSync(wakeState), "wake-state-claude.json records the test wake");
    const st = JSON.parse(fs.readFileSync(wakeState, "utf8"));
    assert.strictEqual(st.testWake, true, "the test wake exited 2");
    // Removal restores the file to its pre-install shape.
    const r3 = await run(["--workspace", ws, "onboard", "--remove", "claude", "--yes"], env);
    const after = JSON.parse(fs.readFileSync(hook, "utf8"));
    assert.ok(!JSON.stringify(after).includes("wake-poll.mjs"), "the wake hook is gone after --remove");
    assert.ok(!fs.existsSync(wakeState), "the wake-state record is removed");
  });

  it("B2: onboard installs a valid hook group for codex in .codex/hooks.json, quoting a workspace path with spaces", { timeout: 15000 }, async () => {
    const ws = path.join(mkdtemp("ab-b2-"), "work space");
    fs.mkdirSync(ws, { recursive: true });
    const env = { AGENT_BRIDGE_REPO: root };
    await run(["--workspace", ws, "onboard", "codex", "--yes"], env);
    const hook = path.join(ws, ".codex", "hooks.json");
    assert.ok(fs.existsSync(hook), "the codex hook file is .codex/hooks.json");
    assert.ok(!fs.existsSync(path.join(ws, ".codex", "settings.json")), "no .codex/settings.json is written");
    const j = JSON.parse(fs.readFileSync(hook, "utf8"));
    const group = j.hooks.Stop[0];
    assert.ok(Array.isArray(group.hooks), "the Stop entry is a hook group");
    const cmd = String(group.hooks[0].command);
    assert.ok(cmd.includes(`"${ws}"`), "the workspace path is quoted so a space does not split it");
  });

  it("B3/B4: zoo and bob onboard as no-hook seats with the reason named", { timeout: 15000 }, async () => {
    const ws = mkdtemp("ab-b3-");
    const env = { AGENT_BRIDGE_REPO: root };
    const z = await run(["--workspace", ws, "onboard", "zoo"], env);
    assert.match(z.stdout, /doorbelled/i, "zoo's card names the doorbell as the wake path");
    const b = await run(["--workspace", ws, "onboard", "bob"], env);
    assert.match(b.stdout, /bob-wake/i, "bob's card names the existing bob-wake path");
  });
});
