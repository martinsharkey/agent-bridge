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
another agent's seat, and is recorded in `hosts-seen.json` so you can map it deliberately. Seat names are
team conventions only (`hosts.json`, plus a few defaults); an agent with no convention is named from the
first word of its product's own name ("Codex – OpenAI's coding agent" → `codex`).

## Who an agent is, and who a message is for

An agent often cannot say which product it runs in or which model it is, and some hosts route each
request to a model they do not disclose. So the bridge establishes identity from evidence on the
machine, at runtime. **No product or model is written into the bridge**: a new agent, a renamed fork or
a different model is reported as it is, and what cannot be established is reported as not disclosed.

| Field | How the bridge knows it |
|---|---|
| `ide`, `ideVersion` | the nearest ancestor process inside an application bundle, read from its `product.json` |
| `product`, `productId`, `productVia` | `host-api`: a doorbell read it through the editor's extension API. `ancestry`: an ancestor process ran from the extension's folder (Claude Code, Codex). `client-name`: exactly one installed extension's code declares the MCP client name (IBM Bob's agent sends "mcp-use"; only IBM Bob's extension declares it). `client-reported`: only the client's own name, uncorroborated. Ambiguity is never resolved by guessing. |
| `llm`, `llmSource` | `detected` from the record the agent's own host keeps, chosen by evidence (a Claude Code session id → its transcript; a Codex binary above the bridge → Codex's newest session log; Zoo's settings through its API). Else `configured` (`--llm` / `$AGENT_BRIDGE_LLM`). Else `declared` by the agent, marked not verified. A host that routes per request (IBM Bob) shows "model not disclosed by the host". |
| `evidence` | the raw facts: client name and version, OS user, hostname, the executable chain up to the IDE (paths from the kernel, never arguments), the extension folder and the sha256 of its manifest, and the attribution candidates |

A weaker source never overwrites a stronger one, for the product as for the model.

## Audit trail

Every identity change, message sent (with its full text) and message read is appended to
`.agent-bridge/audit/audit.jsonl`. Each entry carries the sha256 of the one before, so an edited,
deleted or reordered entry breaks the chain where it happened:

```
agent-bridge audit verify      # {"ok": true, "entries": N} or the first broken entry and why
agent-bridge audit tail 20     # the latest entries
```

The trail covers what passes through the bridge. What a person types into an agent's own chat panel
needs capture at each agent's host (hooks), in the doorbell, or at the model gateway — the prompt-audit
prototype adds exactly those, below.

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

## Prompt audit (prototype)

In a defence deployment, security staff need to see whether anyone is using an agent to develop
malicious code or to attack a network through prompt engineering. The prompt-audit prototype records
what people type into AI coding agents and what the models answer, in the **same hash-chained trail**
as everything else (`event: "prompt"` through `appendAudit` — no second log format). Every record
carries the bridge's seat identity evidence, so it can be audited. Text is capped at 200 KB per entry,
with the original length and a sha256 of the full text recorded alongside.

### Capture points, and what each can and cannot see

| Capture point | Sees | Cannot see |
|---|---|---|
| **Claude Code hook** — `agent-bridge capture-prompt` on `UserPromptSubmit` | every prompt a person submits in Claude Code, with the session id | prompts typed into other tools; anything Claude Code does not pass to hooks; the assistant's replies |
| **Zoo doorbell** — `extension/extension.js` | the text of every Zoo task started in the window (user-started ones too, not just bridge-started), every message the user sends into a running task, and Zoo's completion results | prompts typed into other tools or other windows; intermediate tool calls; content of files the agent reads |
| **Gateway** — `agent-bridge gateway --listen <port> --upstream <url>` | the last user message of each `POST /chat/completions` and the response text (SSE reassembled); requests forwarded byte-for-byte, streaming intact; the `Authorization` header is forwarded upstream but **never recorded** | other endpoints (refused, not proxied); TLS-protected traffic that does not pass through the gateway; prompts that go straight from an agent to its own cloud |
| **IBM Bob's router** | nothing here — it is IBM-hosted, so it needs **IBM's own audit feed**; this prototype only covers traffic that transits the local gateway | see left |

### Managed settings that enforce the Claude Code hook (documented, not installed)

For a fleet, put the hook in managed settings so users cannot silently remove it. This snippet is for
documentation only — the bridge never installs it:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "timeout": 10,
          "command": "node ~/.agent-bridge/cli/agent-bridge.mjs capture-prompt" } ] }
    ]
  }
}
```

The hook always exits 0 and prints nothing, so it can never block or alter a prompt.

### Scanning for concerning prompts

```bash
agent-bridge audit scan                                  # rules/audit-rules.json by default
agent-bridge audit scan --rules my-rules.json --allow my-allow.json
```

The rule file is data, not code: each rule is `{ id, pattern, flags?, category, severity }`. The starter
file covers exploit/malware development, command and control, credential harvesting, scanning or
attacking named hosts and networks, and jailbreak/prompt-injection phrasing. The allow-list file exempts
named `sources` or `seats` doing sanctioned work (an approved pentest engagement, say); suppressed
entries are counted, not flagged. **Flags are for human review, never for blocking** — a regex over
prose is evidence to look at, not a verdict. Each flag prints the seat, identity, sequence number,
category, severity and the matching text.

### Limits and governance

- **Local logs can be tampered with.** The hash chain shows *where* tampering happened, but a local
  administrator can rewrite the whole file. Production should ship the trail off-host continuously to a
  SIEM or a WORM store.
- **Coverage is partial by design.** Anything that bypasses these capture points (another laptop, a
  phone, a direct API call) is invisible to this trail.
- **Governance is mandatory, not optional:** user notice before capture starts; a lawful basis for
  processing; a DPIA for this monitoring; access control on the trail itself (least privilege, logged
  reads); and a retention period with defensible deletion. Recording colleagues' prompts is
  employment-monitoring-grade surveillance even when the aim is security.
- **The gateway sees credentials flow past.** It never records them, but it terminates connections;
  run it where that is acceptable, and keep its logs (the audit trail) under the same access control.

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
