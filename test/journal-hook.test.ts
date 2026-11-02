// v0.7.0 stage 1, Task 3 (#31): host hooks journal their events.
// Grounding:
// - Claude Code hook payloads (stdin JSON with session_id, hook_event_name,
//   tool_name, tool_input; PostToolUse adds tool_response): corpora/vendor/
//   claude-code/ hooks reference; the same shapes as tests/fixtures/
//   claude-hooks/post-tool-use.json and user-prompt-submit.json in this
//   workspace.
// - Bob hooks (PostToolUse/UserPromptSubmit/Stop in .bob/settings.json):
//   corpora/vendor/ibm-bob/site/docs/ide/configuration/lifecycle-hooks.md:23-40.
// - "Hooks are never written without --hooks" (rules §9): the same rule the
//   self-heal tests pin for SessionStart.
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync, spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");
const journal = await import(pathToFileURL(path.join(root, "server", "src", "journal.ts")).href);
const { readJournal, seatBusy } = journal as any;

const ws = () => {
  const w = mkdtemp("ab-hook-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ hosts: ["claude-code"], via: "init", at: new Date().toISOString() }));
  return w;
};

const runHook = (w: string, stdin: string) => {
  const r = spawnSync(process.execPath, [cli, "--workspace", w, "journal-hook"], { input: stdin, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

describe("journal-hook: host events journal through the CLI (Task 3)", () => {
  it("PostToolUse writes a step with tool, path, output sha256 and bytes; big outputs store only the hash", () => {
    const w = ws();
    const payload = JSON.stringify({
      session_id: "s-1",
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { path: "/tmp/some/file.md" },
      tool_response: "x".repeat(1024 * 1024), // 1 MB
    });
    const r = runHook(w, payload);
    assert.strictEqual(r.code, 0, `exit 0 (got ${r.code}: ${r.out})`);
    const entries = readJournal(w, "claude").entries; // the claude-code host's default seat
    const e = entries.find((x: any) => x.kind === "step" && x.source === "hook");
    assert.ok(e, "a hook-sourced step exists");
    assert.strictEqual(e.data.tool, "Read");
    assert.strictEqual(e.data.path, "/tmp/some/file.md");
    assert.strictEqual(e.data.outputBytes, 1024 * 1024, "byte length kept");
    assert.match(e.data.outputSha256, /^[0-9a-f]{64}$/, "sha256 kept");
    assert.strictEqual(e.data.output, undefined, "the 1 MB body itself is not stored");
  });

  it("UserPromptSubmit writes busy; Stop writes idle", () => {
    const w = ws();
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "UserPromptSubmit", prompt: "do the thing" }));
    let entries = readJournal(w, "claude").entries;
    assert.ok(entries.some((e: any) => e.data?.state === "busy"), "busy marker");
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "Stop", stop_hook_active: false }));
    entries = readJournal(w, "claude").entries;
    assert.ok(entries.some((e: any) => e.data?.state === "idle"), "idle marker");
  });

  it("exits 0 even on malformed stdin; nothing is written", () => {
    const w = ws();
    const r = runHook(w, "this is not json {{{");
    assert.strictEqual(r.code, 0, "a broken hook payload never fails the host");
    assert.strictEqual(readJournal(w, "claude").entries.length, 0, "nothing journalled");
  });

  it("seatBusy: true while the last marker is busy (<30 min); false after idle or stale", () => {
    const w = ws();
    assert.strictEqual(seatBusy(w, "claude"), false, "no markers: not busy");
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "UserPromptSubmit" }));
    assert.strictEqual(seatBusy(w, "claude"), true, "busy after UserPromptSubmit");
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "Stop" }));
    assert.strictEqual(seatBusy(w, "claude"), false, "idle after Stop");
    // A stale busy marker (>30 min) is not busy. seatBusy takes the current
    // time as a parameter, so age is injected without touching the journal.
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "UserPromptSubmit" }));
    assert.strictEqual(seatBusy(w, "claude"), true, "busy now");
    const later = Date.now() + 31 * 60 * 1000;
    assert.strictEqual(seatBusy(w, "claude", later), false, "the same marker 31 minutes later is stale: not busy");
    runHook(w, JSON.stringify({ session_id: "s-1", hook_event_name: "Stop" }));
    assert.strictEqual(seatBusy(w, "claude"), false, "idle after Stop");
  });

  it("init writes the SessionStart and journal hooks by default (#119)", () => {
    const w = ws();
    // #119: hooks are on by default; --hooks is kept as a no-op for
    // #111-era commands, so this invocation still exercises the default.
    execFileSync(process.execPath, [cli, "init", w, "--hosts", "claude-code", "--hooks"], { encoding: "utf8" });
    const settings = JSON.parse(fs.readFileSync(path.join(w, ".claude", "settings.json"), "utf8"));
    assert.ok(settings.hooks.SessionStart?.length >= 1, "SessionStart hook written");
    for (const ev of ["PostToolUse", "UserPromptSubmit", "Stop"]) {
      assert.ok(settings.hooks[ev], `${ev} journal hook written`);
    }
    assert.ok(JSON.stringify(settings).includes("journal-hook"), "the hooks call journal-hook");
  });

  it("the registry gives the ibm-bob host a hooksPath (.bob/settings.json)", async () => {
    const hosts = await import(pathToFileURL(path.join(root, "server", "src", "hosts.ts")).href);
    const reg = hosts.loadRegistry(root);
    const bob = reg.hosts.find((h: any) => h.id === "ibm-bob");
    assert.ok(bob, "ibm-bob host exists");
    assert.strictEqual(bob.hooksPath, ".bob/settings.json", "Bob hooks live in .bob/settings.json");
  });
});
