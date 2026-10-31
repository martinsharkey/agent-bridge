// Brief v070-release-notes: every command, tool and flag named in the README
// must exist in today's code. This test reads the README's command and tool
// names and checks each against the bridge's registered tool list
// (server/src/hosts.ts BRIDGE_TOOLS) and the CLI's own subcommand list
// (cli/agent-bridge.mjs). Written first, seen failing on a deliberately wrong
// name, then corrected — see the report in the brief's commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(import.meta.url), "..", "..");
const readme = readFileSync(join(repoRoot, "README.md"), "utf8");

/** The bridge's registered tools, imported from the source that defines them once. */
import { BRIDGE_TOOLS } from "../server/src/hosts.js";

/** The CLI's subcommands, read from the usage string the CLI itself prints. */
function cliSubcommands(): string[] {
  const cli = readFileSync(join(repoRoot, "cli", "agent-bridge.mjs"), "utf8");
  const usageLine = cli.split(/\r?\n/).find((l) => l.includes("usage: init"));
  if (!usageLine) throw new Error("could not find the CLI usage line in cli/agent-bridge.mjs");
  // Words that are subcommands: those matching [a-z][a-z-]+ inside the usage line,
  // excluding flags, placeholders (<...>) and the argument literals below.
  const literals = new Set(["usage", "agent-bridge", "approve", "reject"]);
  const out = new Set<string>();
  for (const m of usageLine.matchAll(/(^|\s)([a-z][a-z-]{2,})(\s|$|\|)/g)) {
    const w = m[2];
    if (literals.has(w) || w.startsWith("--")) continue;
    out.add(w);
  }
  // audit's subcommands (verify, tail) are literals above; every other word is a subcommand.
  return [...out];
}

/**
 * The command, tool and flag names the README names, extracted only from its
 * code blocks (bash/json) and backticked spans, never from prose — so a phrase
 * like "the doctor check" in prose never becomes a name to verify.
 */
function readmeNames(): string[] {
  const names = new Set<string>();
  // 1. `agent-bridge <sub>` in backticks (the CLI's command form).
  for (const m of readme.matchAll(/`agent-bridge ([a-z][a-z-]+)`/g)) names.add(m[1]);
  // 2. `node $B <sub>`, `agent-bridge.mjs <sub>` forms.
  for (const m of readme.matchAll(/(?:\$B|agent-bridge\.mjs) ([a-z][a-z-]+) /g)) names.add(m[1]);
  // 3. `node <cli> <sub> <args...>` full lines: take the word right after the .mjs path.
  for (const m of readme.matchAll(/node (?:~\/\.agent-bridge\/cli\/)?agent-bridge(?:\.mjs|\b)(?: [^\s`]+)* ([a-z][a-z-]+)\b/g)) names.add(m[1]);
  return [...names];
}

test("every command the README names exists in the CLI or the tool list", () => {
  const subs = new Set(cliSubcommands());
  const tools = new Set(BRIDGE_TOOLS);
  const named = readmeNames();
  assert.ok(named.length >= 5, `expected to find command names in the README, found ${named.length}`);
  const missing = named.filter((n) => !subs.has(n) && !tools.has(n));
  assert.deepEqual(missing, [], `README names commands that do not exist: ${missing.join(", ")}`);
});

test("every MCP tool the README names in backticks is registered", () => {
  // Tool mentions look like the `send`/`ask` MCP tool or `wait_for_messages`.
  const candidates = new Set<string>();
  for (const m of readme.matchAll(/`([a-z][a-z_]{3,})`/g)) candidates.add(m[1]);
  const tools = new Set(BRIDGE_TOOLS);
  const named = [...candidates].filter((c) => tools.has(c) || /_(messages|inbox|agents|integration)$/.test(c));
  assert.ok(named.length >= 3, `expected the README to name bridge tools, found ${named.length}`);
  const missing = named.filter((n) => !tools.has(n));
  assert.deepEqual(missing, [], `README names tools that are not registered: ${missing.join(", ")}`);
});

test("the CLI usage line covers every subcommand the README names as a CLI command", () => {
  const subs = new Set(cliSubcommands());
  for (const n of readmeNames()) {
    // A README-named command is either a CLI subcommand or an MCP tool (checked above).
    if (!subs.has(n)) assert.ok(BRIDGE_TOOLS.includes(n), `README command '${n}' is neither a CLI subcommand nor a tool`);
  }
});
