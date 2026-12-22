// v0.7.15 B2: the Codex wake poller, the same pattern as the Claude Code
// one (integrations/codex/0.153/README.md proposes the same asyncRewake
// exit-2 design). CAVEAT, named by the README itself and kept here: the
// Codex hook config LOCATION is NOT verified on any install. Nothing is
// written by `agent-bridge onboard` until the discover step verifies the
// location on the owner's machine; if unverified, onboarding reports it
// and installs nothing — the honest path, not a silent skip.
//
// Usage: node <runtime>/integrations/codex/0.153/wake-poll.mjs <workspace> <seat>
import * as fs from "node:fs";
import * as path from "node:path";

const argv = process.argv.slice(2);
const workspace = argv[0] ?? process.cwd();
const seat = argv[1] ?? "codex";

const BOUND_MS = Number(process.env.AGENT_BRIDGE_WAKE_BOUND_MS || 60_000);
const POLL_MS = Number(process.env.AGENT_BRIDGE_WAKE_POLL_MS || 2000);

const pendingFile = path.join(workspace, ".agent-bridge", `wake-${seat}.json`);

function readPending() {
  try {
    const rec = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
    if (rec && typeof rec.body === "string" && rec.body.trim()) return rec;
  } catch { /* no pending task */ }
  return null;
}

const t0 = Date.now();
for (;;) {
  const pending = readPending();
  if (pending) {
    try { fs.unlinkSync(pendingFile); } catch {}
    process.stderr.write(`agent-bridge wake: seat ${seat} has a waiting task from ${pending.from ?? "unknown"}:\n\n${String(pending.body).slice(0, 4000)}\n\nReply to it through the bridge (read_inbox first), or run the task in this session.\n`);
    process.exit(2);
  }
  if (Date.now() - t0 >= BOUND_MS) process.exit(0);
  await new Promise((r) => setTimeout(r, POLL_MS));
}
