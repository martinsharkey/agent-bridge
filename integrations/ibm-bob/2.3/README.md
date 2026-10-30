# IBM Bob — agent-bridge integration

> **Tested state, 2026-10-30 (v0.6.6, to the owner's decisions of 2026-10-30):**
> - The bridge wakes Bob with the **Agent Bridge mode** in this bundle (`install.json`). Bob runs its own listen loop
>   (`agent-bridge-listen` skill, `wait_for_messages`) in its current chat. The doorbell (`extension/bob-wake.js`,
>   delivery `listener`) only starts that mode once after a reload, and restarts it if requests wait while Bob is idle.
> - The bundle is **opt-in per workspace**: it installs only when the workspace's `.workspace-profile.json` lists it
>   (`bundles: ["ibm-bob"]`). It installs the mode into `.bob/custom_modes.yaml`, `.bob/rules-agent-bridge/`,
>   `.bob/skills/agent-bridge-listen/`, and a 5-minute `timeout` on the agent-bridge MCP entry where none is set
>   (the documented range is 30 s to 5 min). Owner edits are never overwritten; a file the owner deletes stays
>   deleted and is reported (doctor WARN). Every path it writes is inside the workspace.
> - `bobide-insiders chat --reuse-window` does **not** reach Bob (it targets the editor's generic chat). Not a wake path
>   — the header note of 2026-10-29 supersedes the older "confirmed working" claim in the §Wake mechanism history below.
> - Filling Bob's input (`setChatContent`) and pressing Enter through macOS did not submit, and the OS Return press is
>   **removed** in v0.6.6: it could land on an approval button, and nothing the bridge does may press approve or reject.
>   Delivery is a new task in the same panel (`startTask`), or the agent's own listener.
> - Bob 2.3 exports `setChatContent`, `openNewTask`, `startTask`, `startWorkflow`, `getActiveMcpServers`; no
>   `sendMessage` into the current task. Stop hooks cannot block.

| Field | Value |
|---|---|
| Vendor | IBM (ibm-bob) |
| Extension ID | `ibm.bob-code` |
| Extension version | 2.3.0-insider.3 (Insiders build) |
| VS Code base | 1.126.0 |
| CLI binary | the editor bundle's own `bin/bobide-insiders` (not on PATH; resolve from the installed application) |
| Install date | Pre-existing at session 2026-10-29 |
| Bridge seat | `bob` |
| API type | `bob-api` (doorbell adapter, `extension/bob-wake.js`) |

---

## MCP config

File: `.bob/mcp.json` at the workspace root (per-project), under `mcpServers`.

Variable substitution: `${workspaceFolder}` for the workspace path, `${HOME}` for home. `alwaysAllow` array per-server.

Workspace entry (example, `agent-bridge init --hosts ibm-bob` writes it):
```json
{
  "mcpServers": {
    "agent-bridge": {
      "command": "node",
      "args": ["${HOME}/.agent-bridge/server/build/index.js",
               "--workspace", "${workspaceFolder}"],
      "alwaysAllow": ["read_inbox", "send", "reply", "whoami", "list_agents"]
    }
  }
}
```

---

## Hook config

**Workspace hooks (v0.6.6, one copy per workspace):** `.bob/settings.json` → top-level `"hooks"` key.
The bridge only ever writes workspace hooks; it never recommends or configures global (`~/.…`) hooks.

Supported events (Bob IDE 2.0.2+, observed in 2.3.0-insider.3):

| Hook | Blocking | Stdout behavior |
|---|---|---|
| `SessionStart` | No | Injected as model context |
| `UserPromptSubmit` | Yes (exit 2) | Injected as context |
| `PreToolUse` | Yes (exit 2) | Ignored |
| `PostToolUse` | No | Ignored |
| `Stop` | No | Ignored |

Config schema (workspace `.bob/settings.json`):
```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "<script>", "timeout": 30 }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "<script>", "timeout": 10 }] }]
  }
}
```

**Current state:** not configured; the registry declares `hooksPath: ".bob/settings.json"`, and `agent-bridge init`
arms the workspace SessionStart/journal hooks there when the owner runs it with `--hosts ibm-bob`.

---

## Wake mechanism

### Primary: the Agent Bridge mode (this bundle)

The doorbell starts Bob's own listen loop (the `agent-bridge` mode with the `agent-bridge-listen` skill): Bob calls
`wait_for_messages` itself in its current chat, and the doorbell restarts the loop after a reload or when requests
wait while Bob is idle. No OS interaction, no key press.

### Secondary: `SessionStart` hook (attended wake)

When the owner opens Bob (or a session resumes/compacts), the workspace `SessionStart` hook (`.bob/settings.json`,
written by `agent-bridge init --hooks`) runs `agent-bridge session-start`, which briefs Bob from the bridge inbox.

### History: `bobide-insiders chat --reuse-window` (NOT a wake path)

An earlier proposal used the editor CLI's `chat` subcommand through the VS Code IPC socket. Live testing on
2026-10-29 showed it reaches the editor's generic chat, not Bob's agent — it is **not** a wake path, and the
"confirmed working" claim below in the old live-test history was about the generic chat only. Kept as the record
of why it was rejected.

---

## Stop notification

Bob's `Stop` hook cannot block, so no stop-relay is used; the doorbell reads Bob's own per-process log (observed
`ChatManager` "Starting agent loop" / "Agent loop completed" lines) as the busy/idle signal instead.

---

## Current state

| Item | Status |
|---|---|
| MCP config (`.bob/mcp.json`) | Written by `agent-bridge init --hosts ibm-bob` |
| Bridge seat `bob` registered | Live through the doorbell |
| Agent Bridge mode (bundle) | Opt-in per workspace (`.workspace-profile.json` `bundles: ["ibm-bob"]`) |
| `bobide-insiders chat --reuse-window` wake | Rejected — reaches the generic chat, not Bob (2026-10-29) |
| `Stop`/`SessionStart` workspace hooks | `SessionStart` written by init with `--hooks`; `Stop` not used |

---

## Live test

With Bob IDE open and idle in a bridge workspace that has opted into the bundle:

1. Send Bob a request through the bridge (`agent-bridge ask bob "Reply with exactly: WAKE_TEST_OK"`).
2. Observe Bob's chat panel — the listener picks the request up and starts a task.
3. Confirm the reply comes back through the bridge with `WAKE_TEST_OK`.

---

## Known limitations

- `bobide-insiders` binary is not on PATH; it is not used by the bridge (the mode-based wake needs no CLI).
- Bob hooks run with full user permissions (no sandboxing per official docs). Scripts must be reviewed before deployment.
- Bob IDE does not support `asyncRewake` — the mode-based listener is the wake path.
- Bob routes each request to a model it does not disclose; the seat shows "model not disclosed by the host".

---

## Sources

- IBM Bob lifecycle hooks docs: `bob.ibm.com/docs/ide/configuration/lifecycle-hooks` (read 2026-10-29)
- Markus Eisele, "IBM Bob Lifecycle Hooks for Agentic Development": `the-main-thread.com` (Aug 2026)
- `bobide-insiders --help` and `bobide-insiders chat --help` read on 2.3.0-insider.3 (2026-10-29)
- Bob extension API observed in 2.3.0-insider.3 `dist/extension.js` (registry `wakeSource`)
- MCP timeout documented range 30 s to 5 min: vendored `mcp-in-bob.md`
