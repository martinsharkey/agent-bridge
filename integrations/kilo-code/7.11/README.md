# Kilo Code: wake an idle agent

`wake-plugin.mjs` prompts an idle Kilo session when a bridge message is waiting
for its seat: a request from another agent, or "work is waiting" from the work
queue. A busy session is never interrupted by a message (only by the
bridge's `interrupt`, from the lead or the human, which aborts it), and subagent sessions are never
prompted.

## Set up

In the workspace's `kilo.json` (use the full path to your copy of agent-bridge):

```json
{
  "plugin": ["file:///path/to/agent-bridge/integrations/kilo-code/7.11/wake-plugin.mjs"],
  "mcp": {
    "agent-bridge": {
      "type": "local",
      "command": ["node", "/path/to/agent-bridge/server/build/index.js", "--workspace", "/path/to/workspace"],
      "environment": { "AGENT_BRIDGE_NAME": "kilo" },
      "enabled": true
    }
  }
}
```

The plugin's seat is `AGENT_BRIDGE_NAME`, default `kilo`; keep it the same as
the MCP server's. The workspace must already be set up for the bridge.

## Evidence and limits

Tried with Kilo CLI 7.11.3 (`kilo serve`) on Linux with a stand-in model: a
message and a queued work package each prompted the idle session. Not tried in
the VS Code extension, on Windows or macOS, or with a real model.

- After a restart, the folder's most recently used chat is prompted, even if a new
  empty chat is on screen. A folder with no saved chat is not prompted until one exists.
- One window per seat wakes; a second window on the same seat waits its turn.
- Approvals and claim enforcement are not handled by this plugin.
- `agent-bridge onboard` does not install it yet.
