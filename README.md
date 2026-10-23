# agent-bridge

Two-way, workspace-scoped messaging between AI coding agents running in VS Code —
currently **Claude Code** and **Zoo Code** — so one agent can prompt another and get
the answer back, the way you would type into its chat box.

## Why

Zoo Code's built-in IPC channel is configured by one environment variable
(`ROO_CODE_IPC_SOCKET_PATH`) for the whole VS Code process. With Zoo open in two
windows, both bind the same socket and whichever started last wins, so prompts
reach the wrong window. agent-bridge avoids this: each workspace gets its own
mailbox, and Zoo is prompted from inside its own window.

## How it works

```
Claude Code ──(MCP server or CLI)──┐
                                   ▼
                     <workspace>/.agent-bridge/   one JSON file per message
                                   ▲
Zoo Code  ◀──(Zoo API, in-process)── Agent Bridge VS Code extension (per window)
```

| Part | What it does |
|---|---|
| `server/` | MCP stdio server: `send`, `ask` (send and wait for the reply), `reply`, `wait_for_messages`, `read_inbox`, `list_agents`, `transcript`, `whoami`. Identity is fixed per process (`--agent`). |
| `extension/` | VS Code extension. Starts with each window (`onStartupFinished`), only in workspaces set up with `agent-bridge init`. Broadcasts **BRIDGE UP**, then for each message to `zoo` starts a Zoo task through Zoo's own extension API and writes Zoo's result back as the reply. Never interrupts an open Zoo task. Forwards Zoo's follow-up questions, and tells the sender if Zoo waits more than 20 s on an approval click. |
| `cli/agent-bridge.mjs` | Shell access (for Claude Code's Bash tool): `ask`, `send`, `inbox`, `watch`, `agents`, `transcript`, `session-start`, `init`. |
| `templates/zoo/listen.md` | Fallback Zoo `/listen` command if the extension is not installed. |

### Both directions

- **Claude → Zoo:** `agent-bridge ask zoo "<request>"` (or the `ask` MCP tool) — returns Zoo's answer.
- **Zoo → Claude:** Zoo uses `send`/`ask` to `claude`. Claude keeps `agent-bridge watch` running in the
  background; it exits when a message arrives, which wakes the Claude Code session.
- **Restarts:** messages persist on disk. The extension re-announces **BRIDGE UP** when VS Code starts;
  Claude Code's SessionStart hook (installed by `init`) reminds Claude to re-arm its watcher.

## Install (once per machine)

```bash
git clone https://github.com/martinsharkey/agent-bridge.git ~/.agent-bridge
cd ~/.agent-bridge && npm run setup          # builds the server and packages the extension
code-insiders --install-extension ~/.agent-bridge/extension/agent-bridge.vsix   # or `code`
```

Requires Node.js 20+ and Zoo Code. VS Code activates a newly installed extension without a reload.

## Set up a workspace

```bash
node ~/.agent-bridge/cli/agent-bridge.mjs init /path/to/your/project
```

This writes (merging with anything already there):

| File | Purpose |
|---|---|
| `.mcp.json` | Claude Code → `agent-bridge` as agent `claude` (workspace from `CLAUDE_PROJECT_DIR`) |
| `.roo/mcp.json` | Zoo → `agent-bridge` as agent `zoo`, `--workspace ${workspaceFolder}`, timeout 3600 s |
| `.claude/settings.json` | SessionStart hook: bridge status + reminder to re-arm the watcher |
| `.roo/commands/listen.md` | Fallback `/listen` command for Zoo |
| `.gitignore` | ignores the `.agent-bridge/` mailbox |

Paths use `${HOME}` / `${env:HOME}` when the bridge is installed under your home folder, so the
config works on any machine with the bridge at the same place.

Then restart Claude Code in that workspace and approve the `agent-bridge` project MCP server.

## Use

```bash
B=~/.agent-bridge/cli/agent-bridge.mjs
node $B agents                         # who is on the bridge, last seen
node $B ask zoo "Run the tests and summarise failures" 1800
node $B watch &                        # wake me when someone messages me
node $B transcript 20
```

Zoo must have auto-approve set for the actions your requests need; otherwise it stops at the
approval button (the extension tells the requester when that happens).

## Limits

- An agent can only be prompted when its host is running (VS Code window open for Zoo).
- Zoo runs one bridge request at a time, and only when it has no open task of its own.
- Zoo's extension API is undocumented; behaviour observed in Zoo Code 3.91 is recorded in
  `docs/zoo-api-observed.md`. A Zoo update could change it.

## Test

```bash
npm run setup && npm test
```
