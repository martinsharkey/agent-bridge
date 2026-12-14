# Zoo Code — agent-bridge integration

| Field | Value |
|---|---|
| Vendor | Zoo Code (zoocodeorganization) |
| Extension ID | `zoocodeorganization.zoo-code` |
| Version | 3.83.100486 |
| Install date | Pre-existing at session 2026-10-29 |
| Bridge seat | `zoo` |
| API type | `roo-family` |

---

## MCP config

File: `.roo/mcp.json` at the workspace root (per-project).

Variable substitution: `${workspaceFolder}` for the workspace path, `${env:HOME}` for home. `alwaysAllow` array per-server controls auto-approval.

Workspace entry (example, .roo/mcp.json):
```json
{
  "mcpServers": {
    "session-memory": {
      "command": "python3",
      "args": ["${env:HOME}/.agent-bridge/registry/session-memory/server.py",
               "--workspace", "${workspaceFolder}"],
      "alwaysAllow": ["store", "query", "list", "delete"]
    },
    "agent-bridge": {
      "command": "node",
      "args": ["${env:HOME}/.agent-bridge/server/index.mjs",
               "--workspace", "${workspaceFolder}"]
    }
  }
}
```

---

## Hook config

Zoo Code (Roo family) does **not** use a `settings.json` hook system equivalent to Claude Code or IBM Bob. The bridge starts Zoo tasks through Zoo's own **extension API** from the doorbell (the shipped wake path). Zoo also exposes an IPC socket API, described under Wake mechanism below; the bridge does not use it.

There is no hook event for `SessionStart` or `Stop` in the Zoo extension. Zoo's equivalent for bridge notification is:
- Zoo calls MCP tools (including agent-bridge tools) during a task.
- Zoo sends a bridge message at the end of a task using `mcp__agent-bridge__send`.

---

## Wake mechanism

Zoo Code exposes an **IPC Unix domain socket** at:
```
/tmp/roo-code-<id>.sock     (macOS / Linux)
\\.\pipe\roo-code-<id>      (Windows)
```

The socket ID (`<id>`) is set by the running extension instance. It must be discovered at runtime — Zoo does not expose a fixed path. Discovery options:
1. Scan `/tmp/roo-code-*.sock` for the most-recently-modified socket.
2. Read from a state file if the bridge relay writes it on Zoo startup.

### IPC commands (from `@roo-code/ipc` package, Roo-Code repo archived 2026-05-15)

```js
// Start a new task
client.sendCommand({
  commandName: "StartNewTask",
  data: {
    configuration: {},   // optional RooCode settings object
    text: "message body here",
    images: [],
    newTab: false
  }
})

// Resume a task from history
client.sendCommand({ commandName: "ResumeTask", data: "task-id-string" })

// Cancel a task
client.sendCommand({ commandName: "CancelTask", data: "task-id-string" })
```

### IPC events Zoo emits

```
TaskStarted    — when a task begins
TaskCompleted  — when a task finishes
TaskAborted    — when a task is cancelled
Message        — when a task sends a message
```

### Proposed wake relay script

`integrations/zoo-code/3.83/wake.mjs` (not yet built — documentation only):

```js
// Proposed: discover Zoo socket, send StartNewTask with bridge message body
import { createConnection } from "node:net";
import { readdirSync } from "node:fs";
import { join } from "node:path";

function findZooSocket() {
  const socks = readdirSync("/tmp").filter(f => /^roo-code-.+\.sock$/.test(f));
  if (!socks.length) throw new Error("No Zoo IPC socket found in /tmp");
  // Use most-recently-modified
  return join("/tmp", socks.at(-1));
}

function sendStartNewTask(socketPath, text) {
  return new Promise((resolve, reject) => {
    const client = createConnection(socketPath, () => {
      const payload = JSON.stringify({
        commandName: "StartNewTask",
        data: { configuration: {}, text, images: [], newTab: false }
      });
      client.write(payload + "\n");
    });
    client.on("data", d => { resolve(d.toString()); client.destroy(); });
    client.on("error", reject);
  });
}

const text = process.argv[2] ?? "Check agent-bridge inbox and report back.";
const sock = findZooSocket();
await sendStartNewTask(sock, text);
```

**Authorization gate:** This script is not deployed. It requires the workspace owner's GO before use.

---

## Stop notification

Zoo signals task completion by calling `mcp__agent-bridge__send` (or `mcp__agent-bridge__reply`) as a tool call within the task — this is already the standard pattern in this workspace. No additional hook configuration is needed.

---

## Current state

| Item | Status |
|---|---|
| MCP config (`.roo/mcp.json`) | ✅ Configured — agent-bridge MCP server registered |
| Bridge seat `zoo` registered | ✅ Live |
| Wake relay script | ❌ Not built — proposal in §Wake mechanism |
| Stop notification via MCP send | ✅ In use — Zoo already calls `mcp__agent-bridge__send` |

---

## Live test

With Zoo open and idle in a bridge workspace:

1. Find the socket: `ls /tmp/roo-code-*.sock`
2. Send a test message:
   ```bash
   node -e "
   const net = require('net');
   const c = net.createConnection('/tmp/roo-code-<id>.sock', () => {
     c.write(JSON.stringify({commandName:'StartNewTask',data:{text:'Reply with: WAKE_TEST_OK',configuration:{},images:[],newTab:false}}) + '\n');
   });
   c.on('data', d => { console.log(d.toString()); c.destroy(); });
   "
   ```
3. Confirm Zoo starts the task and replies with `WAKE_TEST_OK`.

---

## Known limitations

- Socket ID is not fixed — must be discovered at runtime. Scan `/tmp/roo-code-*.sock`.
- If Zoo is not running, the socket does not exist and StartNewTask fails.
- Roo-Code source repo archived 2026-05-15 (read-only). Zoo Code is a fork/successor — IPC API carried over but may diverge in future versions.
- `alwaysAllow` in `.roo/mcp.json` must include bridge tools for Zoo to call them without prompting.

---

## Sources

- Roo-Code IPC README: `github.com/RooCodeInc/Roo-Code/blob/main/packages/ipc/README.md` (read 2026-10-29; repo archived 2026-05-15)
- Zoo Code extension: `zoocodeorganization.zoo-code@3.83.100486` (confirmed installed 2026-10-29)
- hosts/registry.json `zoo` entry: `api: "roo-family"`, `.roo/mcp.json`
