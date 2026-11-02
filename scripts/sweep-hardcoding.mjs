// Part R sweep: find agent-name literals across the bridge's code that are
// not in the shipped registry, the mailbox defaults, comments, or the
// noliterals allow-list. Prints a report; exit 1 when anything unexpected is
// found (the noliterals test enforces the same for extension/cli/doctor).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const registry = JSON.parse(readFileSync(join(root, "hosts", "registry.json"), "utf8"));
const registryIds = registry.hosts.flatMap((h) => [h.id, h.defaultSeat, ...(h.match.extensionIds ?? []), ...(h.match.clientNames ?? [])]);
const registryRe = new RegExp(registryIds.map((s) => s.replace(/[^a-z0-9.-]/gi, "\\$&")).join("|"), "i");

const SKIP_DIRS = new Set(["node_modules", ".git", "build", ".agent-bridge", "vrag", "docs", "test"]);
const FILES = [
  "cli/agent-bridge.mjs",
  "extension/extension.js",
  "extension/doorbell.js",
  "extension/updater.js",
  "extension/kill-tree.js",
  "scripts/setup.mjs",
  "scripts/run-tests.mjs",
  "server/src/doctor.ts",
  "server/src/hosts.ts",
  "server/src/host.ts",
  "server/src/index.ts",
  "server/src/mailbox.ts",
  "server/src/policy.ts",
];

let findings = 0;
for (const rel of FILES) {
  const lines = readFileSync(join(root, rel), "utf8").split("\n");
  lines.forEach((line, i) => {
    const t = line.trim();
    if (/zoo|claude|roo|cline|bob/i.test(t)) {
      const isComment = t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
      const inRegistry = registryRe.test(t);
      const isEnvVar = /CLAUDE_PROJECT_DIR|CLAUDE_CONFIG_DIR|CLAUDE_CODE_SESSION_ID/.test(t); // documented Claude Code env vars
      const isDefaultHosts = /DEFAULT_HOSTS|"claude-code": "claude"|claude: "claude"|"roo-code": "zoo"|"zoo-code": "zoo"|roo: "zoo"|zoo: "zoo"|"ibm-bob": "bob"|bob: "bob"/.test(t);
      if (!isComment && !inRegistry && !isEnvVar && !isDefaultHosts) {
        findings++;
        console.log(`${rel}:${i + 1}: ${t}`);
      }
    }
  });
}
console.log(findings === 0 ? "sweep: clean — every agent literal is registry-backed, a documented env var, a default, or a comment" : `sweep: ${findings} finding(s)`);
process.exit(findings === 0 ? 0 : 1);
