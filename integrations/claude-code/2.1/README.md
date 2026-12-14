# Claude Code — agent-bridge integration

| Field | Value |
|---|---|
| Vendor | Anthropic (claude-code) |
| Extension ID | `anthropic.claude-code` |
| Extension version | 2.1.310 |
| CLI | `claude` (not on PATH — accessed via extension) |
| Install date | Pre-existing at session 2026-10-29 |
| Bridge seat | `claude` |
| API type | `claude-code-hooks` |

---

## MCP config

File: `.mcp.json` at the workspace root (per-project), under `mcpServers`.

Variable substitution: `${HOME}` for home directory. No `alwaysAllowKey` — uses Claude's standard approval flow.

Workspace entry (example, .mcp.json):
```json
{
  "mcpServers": {
    "agent-bridge": {
      "command": "node",
      "args": ["${HOME}/.agent-bridge/server/index.mjs",
               "--workspace", "<absolute-workspace-path>"]
    }
  }
}
```

Project MCP config: `.mcp.json` at the workspace root under `mcpServers` (the bridge never writes global config; one copy per workspace).

---

## Hook config

Files (workspace): `.claude/settings.json`  
Files (workspace): `.claude/settings.json`  
Files (workspace local, gitignored): `.claude/settings.local.json`

Both files are merged; global always runs. Workspace hooks apply only to the current project. Claude Code supports the richest hook system of the three agents:

| Hook | Blocking | Use |
|---|---|---|
| `SessionStart` | No | Inject bridge inbox as context on startup/resume/compact |
| `UserPromptSubmit` | Yes (exit 2) | Block or enrich prompts |
| `PreToolUse` | Yes (exit 2) | Block specific tool calls |
| `PostToolUse` | No | Run checks after tool use |
| `Stop` | No | Notify bridge when task finishes |
| `asyncRewake` | — | Background command; wakes Claude on exit 2 (see below) |

**Current state:** workspace hooks (`.claude/settings.json`) are written by `agent-bridge init` (default; `--no-hooks` skips them): `SessionStart` runs `session-start`, and `PostToolUse`, `UserPromptSubmit` and `Stop` run `journal-hook`. No wake hook is written. The bridge never writes global config.

---

## Wake mechanism

### Primary: `asyncRewake: true` on a Stop hook command

Claude Code (2.1.x) supports `asyncRewake: true` on command hooks. A command with `asyncRewake: true` runs in the background after `Stop` fires. If the command exits with code 2, Claude Code **wakes the current session** and shows the command's stderr/stdout as a system reminder.

This means: Zoo or Codex can write a pending task to a state file → the `asyncRewake` background process polls until work arrives → exits with code 2 → Claude wakes itself.

Proposed hook (not yet configured):
```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node <workspace>/.agent-bridge/runtime/<version>/integrations/claude-code/2.1/wake-poll.mjs",
            "asyncRewake": true
          }
        ]
      }
    ]
  }
}
```

`wake-poll.mjs` (proposed, not deployed):
```js
// Polls ~/.agent-bridge/state/claude-pending-task.json
// If a task is waiting: print it to stderr, exit 2 (wakes Claude)
// If nothing: exit 0 (Claude stays idle)
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const taskFile = join(process.env.HOME, ".agent-bridge", "state", "claude-pending-task.json");
if (existsSync(taskFile)) {
  const task = JSON.parse(readFileSync(taskFile, "utf8"));
  unlinkSync(taskFile);  // consume it
  process.stderr.write(`[agent-bridge] Pending task from ${task.from}:\n${task.body}\n`);
  process.exit(2);  // wakes Claude
}
process.exit(0);  // nothing pending — stay idle
```

### Secondary: `SessionStart` hook (attended wake)

When the owner opens Claude Code (or a session resumes/compacts), `SessionStart` fires. The workspace hook runs `agent-bridge session-start`, which reads the bridge inbox and injects pending messages as model context — Claude starts the session already briefed.

`init` writes this hook by default; the shape it writes is:
```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PROJECT_DIR}/.agent-bridge/runtime/<version>/cli/agent-bridge.mjs\" session-start",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

---

## Stop notification

Proposed: a `Stop` hook (non-async) writes a `claude-last-stop.json` state file and optionally calls `agent-bridge send`:

```js
// stop-notify.mjs (proposed, not deployed)
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw || "{}");

const stateDir = join(process.env.HOME, ".agent-bridge", "state");
mkdirSync(stateDir, { recursive: true });
writeFileSync(
  join(stateDir, "claude-last-stop.json"),
  JSON.stringify({
    event: "claude-idle",
    session_id: payload.session_id ?? "unknown",
    cwd: payload.cwd ?? "",
    last_message: (payload.last_assistant_message ?? "").slice(0, 500),
    ts: new Date().toISOString()
  }, null, 2)
);
```

**Current state:** Not deployed.

---

## Current state

| Item | Status |
|---|---|
| MCP config (`.mcp.json`) | ✅ Configured — agent-bridge MCP server registered |
| Bridge seat `claude` registered | ✅ Live |
| `asyncRewake` Stop hook | ❌ Not written by `init`; a manual `agent-bridge wake` hook (see the README) |
| `SessionStart` hook | ✅ Written by `init` (`session-start`) |
| Stop notification script | ❌ Not deployed — proposal above |

---

## Live test

To verify `asyncRewake` once the hook is added:

1. Write a test task file:
   ```bash
   mkdir -p ~/.agent-bridge/state
   echo '{"from":"zoo","body":"Reply with: WAKE_TEST_OK","ts":"2026-10-29T14:00:00Z"}' \
     > ~/.agent-bridge/state/claude-pending-task.json
   ```
2. End the current Claude Code task (or wait for Stop to fire naturally).
3. `wake-poll.mjs` runs via `asyncRewake`, finds the file, exits 2.
4. Claude wakes in the same session and receives the message as a system reminder.
5. Confirm Claude replies with `WAKE_TEST_OK`.

---

## Known limitations

- `asyncRewake` requires Claude Code 2.0+ — confirmed available in 2.1.310.
- The woken session is the **same session** that just stopped. Claude retains context. If a compaction occurred, context may be shorter.
- Claude Code hooks run with full user permissions; scripts must be reviewed before deployment.
- `.claude/settings.json` (workspace) changes take effect on the next hook event; no restart needed for `Stop`/`SessionStart` hooks.
- `asyncRewake` background process: if poll script runs indefinitely it must be time-bounded. Recommended: exit 0 after 60 s with no task, rely on next Stop firing another poll cycle.

---

## Sources

- Claude Code hooks reference: `code.claude.com/docs/en/hooks` (read 2026-10-29)
- `asyncRewake` field: confirmed in hooks reference under Command hook fields
- Extension `anthropic.claude-code@2.1.310` confirmed installed 2026-10-29 via `bobide-insiders --list-extensions`
- hosts/registry.json `claude-code` entry: `api: "claude-code-hooks"`, `hooksPath: ".claude/settings.json"`
