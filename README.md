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
| `server/` | MCP stdio server: `send`, `ask` (send and wait for the reply), `reply`, `wait_for_messages`, `read_inbox`, `list_agents`, `transcript`, `whoami`, `discover`. Each process takes a **seat** discovered from the MCP handshake (see [Seats](#seats)). |
| `extension/` | VS Code extension. Starts with each window (`onStartupFinished`), only in workspaces set up with `agent-bridge init`. Broadcasts **BRIDGE UP**, then for each message to `zoo` starts a Zoo task through Zoo's own extension API and writes Zoo's result back as the reply. Never interrupts an open Zoo task. Forwards Zoo's follow-up questions, and tells the sender if Zoo waits more than 20 s on an approval click. |
| `cli/agent-bridge.mjs` | Shell access (for Claude Code's Bash tool): `ask`, `send`, `inbox`, `watch`, `wake`, `agents`, `transcript`, `session-start`, `init`. Needs `AGENT_BRIDGE_NAME`; it never guesses a seat. |
| `templates/zoo/listen.md` | Fallback Zoo `/listen` command if the extension is not installed. |

### Both directions

- **Claude → Zoo:** `agent-bridge ask zoo "<request>"` (or the `ask` MCP tool) — returns Zoo's answer.
- **Zoo → Claude:** Zoo uses `send`/`ask` to `claude`. An idle Claude Code session is woken by an
  `asyncRewake` hook running `agent-bridge wake` (see [Waking an idle Claude Code session](#waking-an-idle-claude-code-session)).
- **Restarts:** messages persist on disk. The extension re-announces **BRIDGE UP** when VS Code starts;
  the wake hook re-arms itself on every SessionStart, so a reload does not leave messages unanswered.

## Seats

A seat is an agent's name on the bridge. It is named after the **extension** that runs it, never the
model behind it: Zoo pointed at an Anthropic model is still `zoo`. Resolution, highest first:

1. `--agent <name>` on the server command — an explicit override, e.g. a second seat on one host.
2. `$AGENT_BRIDGE_NAME`.
3. The MCP `initialize` handshake's `clientInfo.name`, mapped through `<workspace>/.agent-bridge/hosts.json`
   over the built-in defaults (`claude-code`→`claude`, `roo-code`/`zoo-code`→`zoo`, `ibm-bob`→`bob`).
4. The seat this host used last time, from `names.json` (a `discover` rename is remembered per host).

An unrecognised client keeps its own slugified name (`Gemini CLI` → `gemini-cli`) rather than taking
another agent's seat, and is recorded in `hosts-seen.json` so you can map it deliberately. Generic MCP
client libraries (for example `mcp-use`) are **not** mapped on their own. The one exception is IBM Bob,
whose agent introduces itself as `mcp-use`: when the application around it is IBM Bob, it takes `bob`.

## Who an agent is, and who a message is for

An agent often cannot say which product it runs in or which model it is, so the bridge finds out and
tells it. Each seat record carries:

| Field | Meaning | Source |
|---|---|---|
| `product` | "Claude Code", "Zoo Code", "IBM Bob" | the MCP client name; for Zoo, the doorbell reads the extension's `displayName` |
| `productId` | extension id and version | the process the server was launched from, or the doorbell |
| `ide` | "IBM Bob - Insiders", "Visual Studio Code" | the process tree (the enclosing `.app`, or a known editor executable) |
| `llm`, `llmSource` | the model, and how the bridge knows it | `detected` (Claude Code's session transcript; Zoo's settings via its API), else `configured` (`--llm` / `$AGENT_BRIDGE_LLM`), else `declared` (the agent's own `discover`) |

A declared model never overwrites a detected one. IBM Bob does not expose its model locally, so set
`AGENT_BRIDGE_LLM` in its MCP server config or let it declare one.

Every delivery repeats the identity and marks each message:

- `read_inbox` and `wait_for_messages` return `{ you, messages }`. `you.summary` reads like "You are seat
  `zoo` on agent-bridge: Zoo Code running in IBM Bob - Insiders, model openai/glm-5-3 (detected …)", and
  `you.rule` says to act only as that seat and never under another seat's name.
- Each message has `addressedTo` (`"you"` or `"all seats"`), `forYou` and a `note`. A broadcast is
  information: act on it only if it asks you by name.
- The Zoo doorbell starts a task only for a message sent to `zoo`. Broadcasts are marked read and logged,
  never run. Every task opens with Zoo's identity and says the requester is another agent.
- The CLI's `wake`, `watch`, `inbox` and `session-start` print the same identity and mark each message
  `TO YOU` or `BROADCAST, information only`.

- `whoami` / `list_agents` show each seat's identity, `host`, `hostVersion` and `alive`
  (from its pid). A seat whose process has gone is listed `alive: false`, not hidden.
- `discover { name, llm? }` claims or renames a seat and retires the one the process held before.
- Seats registered through the CLI record the short-lived CLI process, so they show `alive: false`
  moments later; MCP-registered seats live as long as the session.

## Waking an idle Claude Code session

Claude Code runs only when prompted or when a background task finishes, so a watcher started in a
session dies with it on reload. `agent-bridge wake` is built for an `asyncRewake` hook: it blocks until a
message this seat has not been woken for arrives, prints it and exits 2, which wakes the session. One
waker per seat (pid lock); a message already announced does not wake it again. Put it on both
`SessionStart` and `Stop` so it re-arms after every reload and every turn:

```json
{
  "env": { "AGENT_BRIDGE_NAME": "claude" },
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "async": true, "asyncRewake": true, "timeout": 86400,
      "command": "node ~/.agent-bridge/cli/agent-bridge.mjs --workspace /path/to/workspace wake" }] }],
    "Stop":         [{ "hooks": [{ "type": "command", "async": true, "asyncRewake": true, "timeout": 86400,
      "command": "node ~/.agent-bridge/cli/agent-bridge.mjs --workspace /path/to/workspace wake" }] }]
  }
}
```

Keep this in `.claude/settings.local.json` (personal, not committed).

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
| `.mcp.json` | Claude Code → `agent-bridge`; the seat comes from the handshake (workspace from `CLAUDE_PROJECT_DIR`) |
| `.roo/mcp.json` | Zoo → `agent-bridge`, `--workspace ${workspaceFolder}`, timeout 3600 s; seat from the handshake |
| `.claude/settings.json` | SessionStart hook: bridge status + reminder to re-arm the watcher |
| `.roo/commands/listen.md` | Fallback `/listen` command for Zoo |
| `.gitignore` | ignores the `.agent-bridge/` mailbox |

Paths use `${HOME}` / `${env:HOME}` when the bridge is installed under your home folder, so the
config works on any machine with the bridge at the same place.

Then restart Claude Code in that workspace and approve the `agent-bridge` project MCP server.

## Use

```bash
export AGENT_BRIDGE_NAME=claude        # the CLI never guesses a seat
B=~/.agent-bridge/cli/agent-bridge.mjs
node $B agents                         # every seat, its host and whether it is alive
node $B ask zoo "Run the tests and summarise failures" 1800
node $B transcript 20
```

Zoo must have auto-approve set for the actions your requests need; otherwise it stops at the
approval button (the extension tells the requester when that happens).

## Limits

- An agent can only be prompted when its host is running (VS Code window open for Zoo).
- In a multi-root VS Code workspace Claude Code reads `.mcp.json` from its own root, which may not be the
  workspace you set up; pass `--workspace` explicitly (or register the server at Claude Code local scope).
- Zoo runs one bridge request at a time, and only when it has no open task of its own.
- Zoo's extension API is undocumented; behaviour observed in Zoo Code 3.91 is recorded in
  `docs/zoo-api-observed.md`. A Zoo update could change it.

## Test

```bash
npm run setup && npm test
```

## Updates

Deployed copies update themselves from **release tags** on this repository. Pushes to `main` are not
deployed until they are tagged.

What the extension does (one minute after VS Code starts, then every 6 hours, or on demand with
**Agent Bridge: Check for updates**):

1. `git fetch --tags` in `~/.agent-bridge`; if the highest `vX.Y.Z` tag is newer than the installed
   `package.json` version, clone that tag into `~/.agent-bridge-staging`.
2. Refuse the release if the tag and `package.json` version differ; run `npm run setup` and `npm test`
   there. If anything fails, the update is discarded and the installed version keeps running.
3. Wait until no bridge request is in flight, then swap: the live clone moves to
   `~/.agent-bridge-previous`, the staged clone becomes `~/.agent-bridge`.
4. Re-run `init` for the workspace (idempotent), reinstall the extension VSIX, broadcast
   `BRIDGE UPDATED vA -> vB` to all agents, and ask before reloading the window.

CLI and hooks use the new version at once; MCP servers on their next restart; the extension after the
reload. Only one VS Code window per machine updates at a time (lock file). **Agent Bridge: Roll back to
previous version** swaps `~/.agent-bridge-previous` back in.

### Releasing

```bash
# bump "version" in package.json (and extension/package.json) to X.Y.Z, commit, then:
npm run setup && npm test
git tag vX.Y.Z && git push origin main --tags
```
