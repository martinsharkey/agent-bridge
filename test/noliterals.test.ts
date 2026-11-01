// Part R, v0.6.0: no agent name is hard-coded in the extension or the CLI.
// Grep-style guard with an explicit allow-list: the literals "zoo" and
// "claude" may appear only in the shipped registry, in mailbox defaults
// (DEFAULT_HOSTS), in comments/docs, or in the allow-listed lines below.
import { describe, it } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Lines that legitimately name a default host or seat, as defaults:
// [file, substring] pairs — kept explicit so every exemption is reviewable.
const ALLOW: Array<[string, string]> = [
  // cli/agent-bridge.mjs
  ["cli/agent-bridge.mjs", 'const DEFAULT_INIT_HOSTS = ["claude-code", "zoo"];'],
  ["cli/agent-bridge.mjs", "CLAUDE_PROJECT_DIR"], // documented Claude Code env var (corpora/vendor/claude-code/mcp.md), not a seat
  ["cli/agent-bridge.mjs", 'x.api === "claude-code-hooks"'], // v0.7.0: registry api schema value, not a seat (journal-hook's seat lookup)
  ["cli/agent-bridge.mjs", 'h.api === "claude-code-hooks"'], // v0.6.8: same schema value (the hook writer's per-host CLI path)
  ["cli/agent-bridge.mjs", "serverFor(host.mcpConfig.homeVar ?? \"${HOME}\", entryVar)"],
  ["cli/agent-bridge.mjs", "const detected = hostsMod.detectInstalledHosts(reg, [wsDir]).map((h) => h.id);"],
  ["cli/agent-bridge.mjs", "const ids = detected.length > 0 ? detected : DEFAULT_INIT_HOSTS;"],
  ["cli/agent-bridge.mjs", "const roo = reg.hosts.find((h) => h.api === \"roo-family\");"],
  ["cli/agent-bridge.mjs", "const hooks = reg.hosts.find((h) => h.api === \"claude-code-hooks\");"], // #51: registry api schema value, not a seat
  // server/src/mailbox.ts seat conventions (defaults, overridable via hosts.json)
  ["server/src/mailbox.ts", '"claude-code": "claude"'],
  ["server/src/mailbox.ts", "claude: \"claude\""],
  ["server/src/mailbox.ts", '"roo-code": "zoo"'],
  ["server/src/mailbox.ts", '"zoo-code": "zoo"'],
  ["server/src/mailbox.ts", "roo: \"zoo\""],
  ["server/src/mailbox.ts", "zoo: \"zoo\""],
  ["server/src/mailbox.ts", '"ibm-bob": "bob"'],
  ["server/src/mailbox.ts", "bob: \"bob\""],
  ["server/src/mailbox.ts", "claude-code→claude"],
  ["server/src/mailbox.ts", "roo-code/zoo-code→zoo"],
  ["server/src/mailbox.ts", "ibm-bob→bob"],
  // server/src/doctor.ts default preamble seat
  ["extension/extension.js", 'const wsVar = host.mcpConfig.workspaceVar ?? "${CLAUDE_PROJECT_DIR:-.}";'], // v0.6.8: documented Claude Code variable (mcp.md:119,123), not a seat
  ["extension/doorbell.js", 'const wsVar = host.mcpConfig.workspaceVar ?? "${CLAUDE_PROJECT_DIR:-.}";'], // v0.7.0 Task 13: same documented Claude Code variable, moved with the self-heal code
  ["server/src/doctor.ts", 'if (v === "CLAUDE_PROJECT_DIR") return env[v] ?? ws;'], // v0.6.8: documented Claude Code variable (mcp.md:119), not a seat
  ["server/src/doctor.ts", 'workerInstructions(p, p.lead ?? "zoo")'],
  ["server/src/doctor.ts", '} else if (format === "claude") {'], // #50: mcpConfig.format schema value, not a seat
  ["server/src/doctor.ts", '} else if (format === "claude") {'], // #50: mcpConfig.format schema value, not a seat
  ["server/src/doctor.ts", "checkAlwaysAllowDefault"],
  ["server/src/doctor.ts", 'const cliVar = host.api === "claude-code-hooks" ? "${CLAUDE_PROJECT_DIR}" : ".";'], // #119: registry api schema value + the documented Claude Code variable (mcp.md:119), not a seat (the hooks-runtime check)
  // server/src/doctor.ts documented IPC env vars (#32), not seats
  ["server/src/doctor.ts", 'for (const name of ["ZOO_CODE_IPC_SOCKET_PATH", "ROO_CODE_IPC_SOCKET_PATH"]) {'],
  ["server/src/doctor.ts", 'return ok("ipc-vars", "no session-wide ZOO_CODE/ROO_CODE IPC socket variables");'],
  // server/src/index.ts comment about seat conventions
  ["server/src/index.ts", "mapped through hosts.json / DEFAULT_HOSTS"],
  ["server/src/index.ts", "Claude Code becomes `claude`"],
  ["server/src/index.ts", "Zoo Code becomes `zoo`"],
];

function check(file: string): string[] {
  const text = fs.readFileSync(path.join(root, file), "utf8");
  const problems: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/zoo|claude/i.test(trimmed)) {
      const isComment = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
      const allowed = ALLOW.some(([f, sub]) => f === file && line.includes(sub));
      if (!isComment && !allowed) problems.push(`${file}:${i + 1}: ${trimmed}`);
    }
  }
  return problems;
}

describe("no hard-coded agent names (part R)", () => {
  it("extension.js contains no zoo/claude literals outside comments", () => {
    assert.deepStrictEqual(check("extension/extension.js"), []);
  });
  it("doorbell.js (the hot-swappable half) contains no zoo/claude literals outside comments", () => {
    assert.deepStrictEqual(check("extension/doorbell.js"), []);
  });
  it("cli/agent-bridge.mjs contains no zoo/claude literals outside the default hosts and allow-list", () => {
    assert.deepStrictEqual(check("cli/agent-bridge.mjs"), []);
  });
  it("server logic contains zoo/claude only as documented defaults", () => {
    assert.deepStrictEqual(check("server/src/doctor.ts"), []);
  });
});
