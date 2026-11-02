// v0.6.9 Part 4 (brief v069-stage1-gaps), extended by #119 (owner ruling,
// 2026-11-01: "The bridge changes hooks not me. I've never changed a hook
// ever."): `doctor --fix` restores EVERY hook the bridge installs for each
// host — Claude Code's SessionStart, PostToolUse, UserPromptSubmit and Stop,
// and Bob's equivalents — at workspace scope only, with NO --hooks gate (the
// bridge repairs hooks itself; the flag is no longer part of the contract).
// Hooks are written only into temp workspaces here.
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// #113: every mkdtemp folder this file makes is removed by the helper's after() hook.
import { mkdtemp } from "./helpers/temp-dir.js";
import { execFileSync } from "node:child_process";
import { seedRuntime } from "./helpers/seed-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "agent-bridge.mjs");

const runCli = (ws: string, args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, "--workspace", ws, ...args], { encoding: "utf8" }) };
  } catch (e: any) {
    return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

/** A workspace whose recorded hosts are claude-code and ibm-bob. */
function ws() {
  const w = mkdtemp("ab-v069-hk-");
  fs.mkdirSync(path.join(w, ".agent-bridge"), { recursive: true });
  fs.writeFileSync(path.join(w, ".agent-bridge", "policy.json"), JSON.stringify({ workspace: "hk", initHosts: ["claude-code", "ibm-bob"] }));
  fs.writeFileSync(path.join(w, ".agent-bridge", "init.json"), JSON.stringify({ bridgeVersion: "0.6.9", hosts: ["claude-code", "ibm-bob"], at: new Date().toISOString(), via: "init" }));
  seedRuntime(w); // #100: a seeded runtime, so doctor --fix never does a real release install
  return w;
}

const readSettings = (w: string, hooksPath: string) => JSON.parse(fs.readFileSync(path.join(w, ...hooksPath.split("/")), "utf8"));

describe("v0.6.9 Part 4 (as #119 leaves it): doctor --fix restores every hook, no gate", () => {
  it("with a fully deleted hooks file, doctor --fix restores SessionStart, PostToolUse, UserPromptSubmit and Stop for claude-code AND ibm-bob", () => {
    const w = ws();
    const r = runCli(w, ["doctor", "--fix"]);
    assert.match(r.out, /doctor --fix: \d+ repair\(s\)/, `the fix ran:\n${r.out}`);
    assert.match(r.out, /hooks restored/, "the repair is reported");
    for (const hooksPath of [".claude/settings.json", ".bob/settings.json"]) {
      const settings = readSettings(w, hooksPath);
      for (const ev of ["SessionStart", "PostToolUse", "UserPromptSubmit", "Stop"]) {
        const groups = settings.hooks?.[ev];
        assert.ok(Array.isArray(groups) && groups.length >= 1, `${hooksPath}: ${ev} hook restored (got ${JSON.stringify(groups)})`);
        const command = (groups ?? []).flatMap((g: any) => g.hooks ?? []).find((h: any) => typeof h.command === "string" && h.command.includes("agent-bridge.mjs"));
        assert.ok(command, `${hooksPath}: ${ev} names the bridge CLI`);
      }
    }
  });

  it("with ONE event deleted from an otherwise whole file, the repair restores exactly that event; the others are not duplicated", () => {
    const w = ws();
    runCli(w, ["doctor", "--fix"]); // whole
    // Delete Bob's UserPromptSubmit and Claude Code's Stop.
    for (const [hooksPath, ev] of [[".bob/settings.json", "UserPromptSubmit"], [".claude/settings.json", "Stop"]] as Array<[string, string]>) {
      const p = path.join(w, ...hooksPath.split("/"));
      const settings = JSON.parse(fs.readFileSync(p, "utf8"));
      delete settings.hooks[ev];
      fs.writeFileSync(p, JSON.stringify(settings, null, 2) + "\n");
    }
    runCli(w, ["doctor", "--fix"]);
    for (const [hooksPath, ev] of [[".bob/settings.json", "UserPromptSubmit"], [".claude/settings.json", "Stop"]] as Array<[string, string]>) {
      const settings = readSettings(w, hooksPath);
      assert.ok(Array.isArray(settings.hooks?.[ev]) && settings.hooks[ev].length >= 1, `${hooksPath}: ${ev} restored`);
    }
    // No duplicates anywhere: every event holds exactly one bridge command.
    for (const hooksPath of [".claude/settings.json", ".bob/settings.json"]) {
      const settings = readSettings(w, hooksPath);
      for (const [ev, groups] of Object.entries<any>(settings.hooks ?? {})) {
        const commands = (Array.isArray(groups) ? groups : []).flatMap((g: any) => g.hooks ?? []).filter((h: any) => typeof h.command === "string" && h.command.includes("agent-bridge.mjs"));
        assert.strictEqual(commands.length, 1, `${hooksPath}: exactly one bridge command under ${ev} (got ${commands.length})`);
      }
    }
  });

  it("the repair is idempotent: a second doctor --fix writes nothing new", () => {
    const w = ws();
    runCli(w, ["doctor", "--fix"]); // whole
    const before = readSettings(w, ".claude/settings.json");
    const r = runCli(w, ["doctor", "--fix"]);
    assert.deepStrictEqual(readSettings(w, ".claude/settings.json"), before, "a whole hooks file is left unchanged");
    assert.doesNotMatch(r.out, /hooks restored/, "no hook repair reported when nothing was stale");
  });
});
