# IBM Bob — agent-bridge integration

> **Tested state, 2026-10-29 (claude, after the owner's live tests; supersedes the "confirmed" claims below):**
> - The bridge wakes Bob with the **Agent Bridge mode** in this bundle (`install.json`). Bob runs its own listen loop
>   (`agent-bridge-listen` skill, `wait_for_messages`) in its current chat. The doorbell (`extension/bob-wake.js`,
>   delivery `listener`) only starts that mode once after a reload, and restarts it if requests wait while Bob is idle.
> - The bridge **auto-installs** this bundle when it detects the Bob extension (`extension/integrations.js`): the mode
>   into `.bob/custom_modes.yaml`, `.bob/rules-agent-bridge/`, `.bob/skills/agent-bridge-listen/`, and a 1-hour
>   `timeout` on the agent-bridge MCP entry where none is set. Owner edits are never overwritten; removals are
>   re-installed and reported to the owner and the lead.
> - `bobide-insiders chat --reuse-window` does **not** reach Bob (it targets the editor's generic chat). Not a wake path.
> - Filling Bob's input (`setChatContent`) and pressing Enter through macOS did not submit (focus lands on the view, not
>   the input box). Kept as `current-chat` delivery for reference only; needs macOS Accessibility.
> - Bob 2.3 exports `setChatContent`, `openNewTask`, `startTask`, `startWorkflow`, `getActiveMcpServers`; no
>   `sendMessage` into the current task. Stop hooks cannot block. The clean current-chat API would need IBM to add one.

| Field | Value |
|---|---|
| Vendor | IBM (ibm-bob) |
| Extension ID | `ibm.bob-code` |
| Extension version | 2.3.0-insider.3 (IBM Bob - Insiders) |
| VS Code base | 1.126.0 |
| CLI binary | `/Applications/IBM Bob - Insiders.app/Contents/Resources/app/bin/bobide-insiders` |
| Install date | Pre-existing at session 2026-10-29 |
| Bridge seat | `bob` |
| API type | `bob-ide-hooks` |

---

## MCP config

File: `.bob/mcp.json` at the workspace root (per-project), under `mcpServers`.

Variable substitution: `${workspaceFolder}` for the workspace path, `${HOME}` for home. `alwaysAllow` array per-server.

Current rfp-platform entry (example):
```json
{
  "mcpServers": {
    "agent-bridge": {
      "command": "node",
      "args": ["${HOME}/.agent-bridge/server/index.mjs",
               "--workspace", "${workspaceFolder}"],
      "alwaysAllow": ["read_inbox", "send", "reply", "whoami", "list_agents"]
    }
  }
}
```

---

## Hook config

Global hooks: `~/.bob/settings/settings.json` → top-level `"hooks"` key  
Workspace hooks: `.bob/settings.json` → top-level `"hooks"` key  
Both merge; global always runs.

Supported events (Bob IDE 2.0.2+, confirmed in 2.3.0-insider.3):

| Hook | Blocking | Stdout behavior |
|---|---|---|
| `SessionStart` | No | Injected as model context |
| `UserPromptSubmit` | Yes (exit 2) | Injected as context |
| `PreToolUse` | Yes (exit 2) | Ignored |
| `PostToolUse` | No | Ignored |
| `Stop` | No | Ignored |

Config schema:
```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "<script>", "timeout": 30 }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "<script>", "timeout": 10 }] }]
  }
}
```

**Current state:** `~/.bob/settings/settings.json` has no `hooks` key as of 2026-10-29. Not yet configured.

---

## Wake mechanism

### Primary: `bobide-insiders chat --reuse-window` (confirmed working)

Bob IDE's CLI exposes a `chat` subcommand that routes a prompt into the running IDE instance via the VS Code IPC socket:

```
IPC socket: ~/Library/Application Support/IBM Bob - Insiders/1.12-main.sock
```

Confirmed on 2.3.0-insider.3:
```
bobide-insiders chat [options] [prompt]

  -m --mode <mode>     'ask', 'edit', 'agent' (default), or custom mode
  -a --add-file <path> Add file as context
  --maximize           Maximize chat view
  -r --reuse-window    Use the last active window  ← routes to running instance
  -n --new-window      Open an empty window
```

**Full binary path** (not on PATH):
```
/Applications/IBM Bob - Insiders.app/Contents/Resources/app/bin/bobide-insiders
```

**Wake command:**
```bash
/Applications/IBM\ Bob\ -\ Insiders.app/Contents/Resources/app/bin/bobide-insiders \
  chat "message body here" \
  --reuse-window \
  --mode agent
```

If Bob IDE is open in rfp-platform, this delivers the prompt to the chat as if Martin typed it. No human input required.

### Secondary: `SessionStart` hook (attended wake)

When Martin opens Bob (or a session resumes/compacts), a `SessionStart` hook can read the bridge inbox and inject pending messages as model context. Bob starts the first turn already briefed.

Proposed hook entry in `~/.bob/settings/settings.json` (not yet configured):
```json
{
  "hooks": {
    "SessionStart": [{
      "hooks": [{
        "type": "command",
        "command": "node ~/.agent-bridge/integrations/ibm-bob/2.3/session-start-pull.mjs",
        "timeout": 10
      }]
    }]
  }
}
```

---

## Stop notification

Proposed: `Stop` hook writes a state file so Zoo/Codex know Bob is idle, and optionally sends a bridge reply.

Proposed `Stop` hook entry in `~/.bob/settings/settings.json` (not yet configured):
```json
{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "node ~/.agent-bridge/integrations/ibm-bob/2.3/stop-notify.mjs",
        "timeout": 30
      }]
    }]
  }
}
```

`stop-notify.mjs` (proposed, not deployed):
```js
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw || "{}");

const stateDir = join(process.env.HOME, ".agent-bridge", "state");
mkdirSync(stateDir, { recursive: true });
writeFileSync(
  join(stateDir, "bob-last-stop.json"),
  JSON.stringify({
    event: "bob-idle",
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
| MCP config (`.bob/mcp.json`) | ✅ Configured — agent-bridge MCP server registered |
| Bridge seat `bob` registered | ✅ Live |
| `bobide-insiders chat --reuse-window` wake | ✅ Confirmed working on 2.3.0-insider.3 |
| Wake relay script (bridge → bobide-insiders) | ❌ Not built — see §Wake mechanism |
| `Stop` hook (stop-notify.mjs) | ❌ Not configured — proposal above |
| `SessionStart` hook (attended wake) | ❌ Not configured — proposal above |

---

## Live test

With Bob IDE open and idle in rfp-platform workspace:

1. In a terminal:
   ```bash
   /Applications/IBM\ Bob\ -\ Insiders.app/Contents/Resources/app/bin/bobide-insiders \
     chat "Reply with exactly: WAKE_TEST_OK" \
     --reuse-window --mode agent
   ```
2. Observe Bob's chat panel — it should receive the prompt and start a new task.
3. Confirm Bob replies with `WAKE_TEST_OK`.

---

## Known limitations

- `bobide-insiders` binary is not on PATH. Full path required or symlink needed.
- Requires Bob IDE to be running (window open). If closed, `--reuse-window` opens a new window (still works).
- If Bob is mid-task, `--reuse-window` behaviour untested — may queue the prompt or open a new task. Test before relying on this.
- Bob hooks run with full user permissions (no sandboxing per official docs). Scripts must be reviewed before deployment.
- `~/.bob/settings/settings.json` note: this file is the global settings file for IBM Bob IDE (not Bob Shell, which uses `~/.bob/settings.json` without the extra `settings/` directory).
- Bob IDE does not support `asyncRewake` — use the `bobide-insiders chat` CLI path instead.

---

## Sources

- IBM Bob lifecycle hooks docs: `bob.ibm.com/docs/ide/configuration/lifecycle-hooks` (read 2026-10-29)
- Markus Eisele, "IBM Bob Lifecycle Hooks for Agentic Development": `the-main-thread.com` (Aug 2026)
- `bobide-insiders --help` and `bobide-insiders chat --help` confirmed on 2.3.0-insider.3 (2026-10-29)
- IPC socket confirmed: `~/Library/Application Support/IBM Bob - Insiders/1.12-main.sock`
- VS Code CLI docs `code chat` subcommand: `code.visualstudio.com/docs/configure/command-line` (read 2026-10-29)
- Full investigation: `rfp-platform/docs/reviews/2026-10-29-IBM-BOB-WAKE-HOOK-INVESTIGATION.md`
