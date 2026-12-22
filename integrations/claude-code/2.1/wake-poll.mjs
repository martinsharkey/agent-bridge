// v0.7.15 B1: the Claude Code wake poller, from the integration README's
// asyncRewake design (integrations/claude-code/2.1/README.md, read in
// full): a Stop hook with asyncRewake: true runs this in the background
// after Claude stops; exit 2 wakes the same session and shows the script's
// stderr as a system reminder; exit 0 leaves it idle. The README's
// limitation note: a poll that runs indefinitely must be time-bounded —
// exit 0 after 60 s with no task and rely on the next Stop firing another
// poll cycle.
//
// Usage (from .claude/settings.json, installed by `agent-bridge onboard`):
//   node <runtime>/integrations/claude-code/2.1/wake-poll.mjs <workspace> <seat>
// The workspace and seat arguments are written by the onboard installer;
// without them the script falls back to the CLAUDE_PROJECT_DIR workspace
// and the seat name "claude".
import * as fs from "node:fs";
import * as path from "node:path";

const argv = process.argv.slice(2);
const workspace = argv[0] ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const seat = argv[1] ?? "claude";

// Time bound: exit 0 (stay idle) after this many ms with no task (the
// README's recommendation: 60 s; overridable by env for tests).
const BOUND_MS = Number(process.env.AGENT_BRIDGE_WAKE_BOUND_MS || 60_000);
// Poll interval inside the bound.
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
    // Exit 2 wakes the session; stderr becomes the system reminder the
    // woken Claude reads. The pending record is consumed here so the next
    // Stop does not re-wake for the same task.
    try { fs.unlinkSync(pendingFile); } catch {}
    process.stderr.write(`agent-bridge wake: seat ${seat} has a waiting task from ${pending.from ?? "unknown"}:\n\n${String(pending.body).slice(0, 4000)}\n\nReply to it through the bridge (read_inbox first), or run the task in this session.\n`);
    process.exit(2);
  }
  if (Date.now() - t0 >= BOUND_MS) {
    // Nothing arrived within the bound: stay idle. The next Stop fires
    // another poll cycle.
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
