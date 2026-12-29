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
| `server/` | MCP stdio server: `send`, `ask` (send and wait for the reply), `reply`, `wait_for_messages`, `read_inbox`, `cancel`, `decide`, `interrupt`, `queue`, `queue_drop`, `queue_reorder`, `reload`, `update_check`, `status`, `list_agents`, `transcript`, `whoami`, `discover`, `note`, `resume`, `lookup_integration`. Each process takes a **seat** discovered from the MCP handshake (see [Seats](#seats)), and tells the agent how to use the bridge (see [How agents learn to use it](#how-agents-learn-to-use-it)). |
| `extension/` | VS Code extension. Starts with each window (`onStartupFinished`), only in workspaces set up with `agent-bridge init`. Broadcasts **BRIDGE UP**, then for each message to `zoo` starts a Zoo task through Zoo's own extension API and writes Zoo's result back as the reply. Never interrupts an open Zoo task. Forwards Zoo's follow-up questions, and tells the sender if Zoo waits more than 20 s on an approval click. |
| `cli/agent-bridge.mjs` | Shell access (for Claude Code's Bash tool): `ask`, `wait`, `send`, `cancel`, `decide`, `interrupt`, `reload`, `update-check`, `status`, `queue`, `queue-drop`, `queue-reorder`, `inbox`, `watch`, `wake`, `agents`, `transcript`, `session-start`, `journal-hook`, `init`, `audit`, `doctor`, `mesh`. `ask`, `wait`, `send`, `inbox`, `watch` and `wake` need `AGENT_BRIDGE_NAME` (the CLI never guesses a seat); the control commands act as the human seat when it is unset. |
| `templates/listen.md` | Fallback Zoo `/listen` command if the extension is not installed. |

### Both directions

- **Claude → Zoo:** `agent-bridge ask zoo "<request>"` (or the `ask` MCP tool) — returns Zoo's answer.
- **Zoo → Claude:** Zoo uses `send`/`ask` to `claude`. An idle Claude Code session is woken by an
  `asyncRewake` hook running `agent-bridge wake` (see [Waking an idle Claude Code session](#waking-an-idle-claude-code-session)).
- **Restarts:** messages persist on disk. The extension re-announces **BRIDGE UP** when VS Code starts;
  the wake hook re-arms itself on every SessionStart, so a reload does not leave messages unanswered.

## Work queue

Agents claim work instead of being handed it. `work_add` puts a package in the queue (with a policy lead,
only the lead or the human seat may). A free agent calls `work_claim`, then `work_checkin` after each step
with a note of what is done and what is next, and `work_done` at the end. A claim lasts `leaseMinutes`
(default 30) from the last check-in. After that plus 5 minutes, another agent can claim the package; it gets
the notes, and the old holder can no longer check in or finish it. `work_list` shows the queue. State is in
`.agent-bridge/work/`. The queue is local to one workspace.

## Adding a compatible agent

No agent is hard-coded in the bridge. Every host it knows — and any new one — is an entry in
[`hosts/registry.json`](hosts/registry.json) (shipped, each entry citing its vendor evidence in
`source`) or in the workspace's `.agent-bridge/policy.json` under `hosts: [...]` (overrides the
registry by `id`). Adding an agent is a data change, never a code change: `agent-bridge init
--hosts <id>` then writes its MCP config from the entry, and the VS Code extension drives every
installed extension the entry matches. "Compatible" means one of three `api` types:

| `api` | What the agent needs | How the bridge reaches it |
|---|---|---|
| `roo-family` | a VS Code extension exporting the task API (`startNewTask`, `sendMessage`, `getCurrentTaskStack`, task events — observed in Zoo Code 3.91, shared by Roo-family forks) | the doorbell extension starts a task in the agent's own window, one doorbell per installed host, seat = the entry's `defaultSeat` (or the policy handle for that seat) |
| `claude-code-hooks` | hooks in a settings file; `init` writes `SessionStart` (status and re-arm reminder) plus `PostToolUse`, `UserPromptSubmit` and `Stop` journal hooks | to wake an idle session, add a blocking `agent-bridge wake` hook yourself (see below): it waits until a message for that seat arrives and exits 2 to wake the session. `init` does not write it |
| `mcp-only` | an MCP client that can run a stdio server | can send/receive through the mailbox tools, but nothing can wake it; it must listen (`wait_for_messages`) or poll |

The entry to add (in `hosts/registry.json` for a permanent addition, or
`.agent-bridge/policy.json` `hosts` to try one in a single workspace):

```json
{
  "id": "myfork",
  "displayName": "My Fork",
  "match": { "extensionIds": ["publisher.my-fork"] },   // or { "clientNames": ["My Fork"] }
  "defaultSeat": "myfork",
  "api": "roo-family",                                   // or "claude-code-hooks" | "mcp-only"
  "hooksPath": ".myfork/settings.json",                  // only for claude-code-hooks
  "mcpConfig": {
    "path": ".myfork/mcp.json",                          // where init writes the server entry
    "format": "roo",                                     // "roo" | "claude" | "vscode" | "bob"
    "workspaceVar": "${workspaceFolder}",                // the host's workspace variable, or null
    "homeVar": "${env:HOME}",                            // the host's home variable, or null
    "alwaysAllowKey": "alwaysAllow"                      // or null when the host has none
  }
}
```

Formats are grounded in vendor docs: Claude Code `.mcp.json` (mcpServers), Zoo/Roo `.roo/mcp.json`
(mcpServers, alwaysAllow, `${workspaceFolder}`/`${env:VAR}`), IBM Bob `.bob/mcp.json`
(mcpServers, alwaysAllow), VS Code `.vscode/mcp.json` (`servers`). The registry ships entries only
where vendor or observed evidence exists (each `source` field names it); Cline, Kilo and others are
deliberately absent until evidence is added. `agent-bridge init` with no `--hosts` configures the
hosts already present in the workspace, else Claude Code + Zoo — today's behaviour unchanged.

## How agents learn to use it

An agent that connects to the bridge is not expected to know it. Three things tell it, from the
shortest to the most complete:

1. **The MCP `instructions`** (server/src/instructions.ts), delivered in the `initialize` result and
   so in front of the model by any MCP host with no setup. It walks the workflow in order: `whoami`
   and `list_agents` first; `ask` and `send` to talk (a broadcast is information, never a request);
   `read_inbox` or `wait_for_messages` to listen, because nothing interrupts an agent unless its host
   wakes it; `reply` to every request it acts on, or the sender waits until it times out; the control
   tools and who may use them; and how paired workspaces appear (`<alias>-<seat>`). It also names the
   lead seat from `policy.json`, the paired workspaces from the mesh config, and `.agent-bridge/GUIDE.md`
   when it exists, so it is true of the workspace the agent is in.
2. **Each tool's own description**, which says when to use it and what comes back.
3. **`.agent-bridge/GUIDE.md`**, generated by `init` and `doctor --fix` (so it never drifts from what is
   installed): the workspace's tools, rules and process, and the same bridge workflow with the CLI
   commands. Run `doctor --fix` in an existing workspace to regenerate it.

What the bridge cannot do is make a host call the tools. A host with a wake mechanism (Zoo's doorbell,
Claude Code's `wake` hook) rings a sleeping agent; an `mcp-only` host only sees messages when the agent
reads its inbox, which is why the instructions say to.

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

The trail covers what passes through the bridge. It does not see what a person types into an agent's
own chat panel; that needs capture at each agent's host (hooks) or at the model gateway.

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
      "command": "node /path/to/workspace/.agent-bridge/runtime/<version>/cli/agent-bridge.mjs --workspace /path/to/workspace wake" }] }],
    "Stop":         [{ "hooks": [{ "type": "command", "async": true, "asyncRewake": true, "timeout": 86400,
      "command": "node /path/to/workspace/.agent-bridge/runtime/<version>/cli/agent-bridge.mjs --workspace /path/to/workspace wake" }] }]
  }
}
```

Keep this in `.claude/settings.local.json` (personal, not committed).

## Install

One bridge copy per workspace: the roles and the Bob briefcase are local to a workspace, not global, so
each workspace installs and updates its own runtime at `<workspace>/.agent-bridge/runtime/<version>/`.

**Where tests run (#142, owner ruling 2026-11-01):** the full test suite runs **once, in the dev
workspace, before the release tag**. Workspaces only install — the updater's staging fetches the tag,
builds (`npm run setup`), installs and checks integrity (tag on origin/main, expected build outputs,
package.json version matching the tag); it runs **no test of any kind** on the install target. The
owner, 2026-11-01: "You shouldn't be running tests on other machines. These are live machines writing
code and being used for business."

**Once per machine** (the editor extension only):

```bash
git clone https://github.com/martinsharkey/agent-bridge.git /tmp/agent-bridge   # any throwaway folder
cd /tmp/agent-bridge && npm run setup
code-insiders --install-extension /tmp/agent-bridge/extension/agent-bridge.vsix   # or `code`
```

**Per workspace**, run `init` in the project (it installs the newest release tag from the origin into the
workspace's own runtime, then writes the configs):

```bash
node /tmp/agent-bridge/cli/agent-bridge.mjs init /path/to/your/project
```

Requires Node.js 20+; the default hosts are Claude Code and Zoo Code, and `--hosts` picks others (the agent mesh needs Node 24.7+ on the machine that runs its gateway). VS Code activates a newly installed extension without a reload.

**Migrating from a shared install:** a workspace still using `~/.agent-bridge` (a v0.6.x shared clone)
keeps running the release it had: the self-heal repair copies it into the workspace runtime
(`<workspace>/.agent-bridge/runtime/<version>/`) on the next session start, without jumping versions. The
home copy is left untouched until no workspace uses it. A brand-new workspace never installs from the home
copy — only from a release tag.

## Set up a workspace

`agent-bridge init /path/to/your/project` (the per-workspace step above) writes, merging with anything
already there:

| File | Purpose |
|---|---|
| `.agent-bridge/runtime/<version>/` | this workspace's own copy of the bridge (CLI, server, extension helpers) |
| `.agent-bridge/GUIDE.md`, `init.json`, `policy.json` | the generated guide agents are pointed at, the install record, and the workspace policy |
| `.mcp.json` | Claude Code → `agent-bridge`; the seat comes from the handshake (workspace from `CLAUDE_PROJECT_DIR`) |
| `.roo/mcp.json`, `.bob/mcp.json`, `.vscode/mcp.json` | the same server for Zoo/Roo, IBM Bob and VS Code, as `--hosts` selects; `--workspace ${workspaceFolder}`, timeout 3600 s for Zoo |
| `.claude/settings.json`, `.bob/settings.json` | hooks: `SessionStart` (bridge status + reminder to re-arm the watcher) and the `PostToolUse`, `UserPromptSubmit` and `Stop` journal hooks; `--no-hooks` skips them |
| `.roo/commands/listen.md` | Fallback `/listen` command for Zoo and Roo |
| `tools/backlog.md/` and `backlog/` | the Backlog.md board: the pinned tool, `backlog/config.yml` and the board guides (opt out in `.workspace-profile.json`); its MCP server `backlog.md` is added to every host config |
| registry servers | any server the `.workspace-profile.json` `registry` lists (for example `source-library`), in every host config |
| `.gitignore` | ignores the `.agent-bridge/` mailbox |

Paths use the host's own workspace variable (`${CLAUDE_PROJECT_DIR}` for Claude Code, `${workspaceFolder}`
for the roo/bob/vscode formats) into the workspace's own runtime, so the config works on any machine with
the repository checked out anywhere.

Then restart Claude Code in that workspace and approve the `agent-bridge` project MCP server.

## Workspace policy, handles and doctor (v0.6.0)

### policy.json — what workers may do, and who they are

A workspace may declare a policy file, `<workspace>/.agent-bridge/policy.json`. It is **JSON, not
YAML**: the consensus allowed "policy.yaml or a section of AGENTS.md", but JSON was chosen and kept
for policy — a single small file read on every send, checked with `JSON.parse`. (YAML is parsed by
the `yaml` package where the integration bundles need it, v0.6.6; policy stays JSON.)

```json
{
  "workspace": "example-workspace",
  "owner": "<the owner's git identity>",
  "handles": { "claude": "bob-briefcase", "zoo": "bob-briefcase/zoo" },
  "workers": { "git": "commit-only", "shell": "plain-only" },
  "lead": "claude"
}
```

| Key | Meaning |
|---|---|
| `workspace` | the workspace's name, declared here and never guessed from the folder name |
| `owner` | optional human owner; `doctor` warns when the repo's git identity is the owner's while a handle is set |
| `handles` | seat → estate-unique handle (F20). Handles must be unique within the file |
| `workers.git` | `none` \| `commit-only` \| `full` — what workers may do; push and merge are always lead-only |
| `workers.shell` | `plain-only` \| `any` |
| `lead` | the seat that may push and merge |
| `project.repo` | the one repository this workspace works on, spelled exactly as the clone's `origin`; only the owner edits this file |
| `project.path` | where that repository is cloned, relative to the workspace (`.` when the workspace is the clone). Worker git writes in its main checkout are refused like the workspace's own. The guard reads the pending command's text, so it catches a write that names that checkout, not every way of reaching it |
| `updates.paused` | `true` stops every update check before any fetch (#142, the documented pause switch) |
| `updates.maxStagingAttempts` | stop retrying a version after N failed stagings (default 3, #142) |
| `updates.diskFloorGB` | refuse to stage below this free-disk floor (default 10 GB, #142) |

**The doorbell builds its instruction from this file** (F7a). With no policy file, behaviour is
exactly as before: every Zoo request is prefixed "Plain commands only: no pipes, no &&, no 2>&1. Do
not run git." With a policy, the instruction states what the seat may do — the shell rule, the git
rule, and the seat's handle with the exact `git -c user.name=<handle> -c user.email=<handle>@users.noreply.github.com commit ...` identity to commit under. An invalid file keeps today's behaviour,
is logged, and `doctor` reports FAIL.

**Policy beats brief** (F7a amendment): `ask` and `send` accept an optional `needs` array —
`"git:commit" | "git:push" | "git:merge" | "git:tag" | "shell:any"`. If the recipient's policy
forbids one, the bridge does not deliver the request; it replies to the sender at once with a
`refused` message naming the policy rule, and the refusal is recorded in the audit trail.

Write or update the policy with `init` (other keys are never overwritten; duplicate handles are
refused):

```bash
node $B init /path/to/ws --workspace-name agenticsquadtemplate --handle claude=bob-briefcase --handle zoo=bob-briefcase/zoo
```

### Cancelling a request (F4)

A sender that no longer wants a reply — the question was answered another way, the task changed — cancels it:

```bash
agent-bridge cancel <messageId> [reason]
```

Cancellation is issuer-only: a seat can cancel its own request, never another seat's. With `AGENT_BRIDGE_NAME` unset the CLI acts as the human seat, so the person at the terminal can cancel any request. A request still queued is dropped and never picked up. A request already running in a doorbell host (Zoo, Roo) is cancelled through the host's own API only when the host's current task is that request's task; otherwise nothing is cancelled and the sender gets `CANCEL NOT APPLIED`, so a cancel can never stop the owner's own task. The sender gets exactly one `CANCELLED` reply, so a waiting `ask` returns instead of running to its timeout, and a reload never re-runs a cancelled request. Cancelling while the host has handed work to a subtask is not covered by the tests yet.

### Handles (F20)

Every message stored carries `fromHandle` when policy gives the sender one; `whoami` reports the
handle; `list_agents` and `discover` show the handle beside the seat and workspace; the audit trail
records it. Agents sign commits and posts with their handle — never as the owner.

### doctor

```bash
agent-bridge doctor          # or --json; add --fix to repair what it can
```

One command that checks the whole install and says exactly what to fix; exit 1 on any FAIL:

- **environment** — `HOME` (and `USERPROFILE` on Windows) set, node version;
- **versions** — extension, server and root package.json agree, and the installed VSIX matches;
- **mcp-configs** — every MCP config naming agent-bridge (`.mcp.json`, `.roo/mcp.json`,
  `.bob/mcp.json`, `.vscode/mcp.json`) resolves, including `${workspaceFolder}`, and its command path exists;
- **alwaysAllow** — Zoo's `.roo/mcp.json` covers every bridge tool;
- **seats** — liveness per seat, and a warning when two live sessions claim one seat;
- **multi-root** — the workspace file lists the folders the bridge expects;
- **policy** — `policy.json` valid, with the doorbell preamble it would produce;
- **git-identity** — `git config user.name` equal to the policy `owner` while a handle is set →
  WARN "agents commit as the owner; use -c user.name=<handle>";
- **updater** — the last self-update result, from the updater's own state file next to the
  live clone: OK when the last check updated cleanly (or no state is recorded yet), WARN with
  the reason and fix when it failed or was deferred.

### Self-update: policy controls, recovery and no-prompt reload

The updater runs by itself and corrects itself — no human step anywhere in an update — and it honours
the workspace policy (`policy.json`), checked in this order:

- **`updates.paused` (#142, the pause switch)** — `true` stops every update check **before any
  fetch**: nothing is fetched, staged, built or run until the owner clears it. The state file records
  `updates-paused` so `doctor` shows it.
- **`runtime.pin` (#102)** — a newest release tag above the pin stages nothing. The pin is the only
  way a workspace stays behind the newest release.
- **The retry cap, `updates.maxStagingAttempts` (#142 (5), default 3)** — a version that failed its
  staging that many times is not retried until a NEWER tag appears or the owner asks (a forced check
  — "Check for updates" — resets it). The counts persist in the updater's state file.
- **The disk floor, `updates.diskFloorGB` (#142 (6), default 10)** — staging is refused when the
  free disk at the staging location is below the floor. The lead and the owner are told ONCE (a
  single `UPDATE NOT STAGED` broadcast), not on every check.
- **Staging-aside folders (#142 (8))** — at most ONE `<staging>-aside-*` folder is kept; older ones
  are swept on every check.
- **Staging runs no tests (#142)** — see [Install](#install). Staging fetches, builds, installs and
  checks integrity only.

- **Stale staging folders (#30).** A staging folder that cannot be deleted (Windows `EPERM`/`EBUSY`
  from a lock) is retried by `fs.rmSync`'s own `maxRetries`/`retryDelay`, then renamed aside to
  `<staging>-aside-<timestamp>` and the update continues on a fresh staging clone. Aside copies are
  swept on later checks; a failure to sweep them never fails a check.
- **Backoff.** A failed or deferred check retries after 1, 2, 5, 15 minutes, then at the normal
  6-hour interval. A half-built staging folder left by a deferred run is removed on the next check.
- **Alerts.** On a failure the bridge broadcasts `UPDATE FAILED <version>: <reason>` to the
  workspace's seats (subject `update`), at most once per failure kind per version; on a deferral
  `UPDATE DEFERRED <version>: <reason>` once; before a reload `UPDATE APPLIED <version>`. The last
  result is recorded in the updater's state file under the bridge's own data (never in a workspace),
  and `doctor` reports it.
- **No prompt when idle (#31 interim).** When the swap succeeds and every doorbell host's task
  stack is empty, the window reloads without asking. When a task is open, the reload waits for it
  to end. Set `agentBridge.update.confirmReload` (default `false`) to keep the old
  ask-first behaviour.

## Use

```bash
export AGENT_BRIDGE_NAME=claude        # the CLI never guesses a seat
B="$PWD/.agent-bridge/runtime/<version>/cli/agent-bridge.mjs"   # this workspace's own copy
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

## The journal and resume (v0.7.0)

Every seat keeps a journal at `.agent-bridge/journal/<seat>.jsonl` — append-only, sha256-chained
(the same chain helper as the audit trail), with entry kinds goal, step, evidence, decision,
promise, blocked, done and abandoned. Secrets are redacted before anything is written, entry text
is capped at 4,096 chars, and a torn last line from a crash is skipped by readers. The bridge, the
host hooks and the doorbell all journal their events.

- **What a seat notes:** the `note` MCP tool records an intent entry — what you decided, promised,
  are about to do, or are blocked on. Notes survive reloads, restarts and handovers, and attach to
  your most recent open goal when no task id is given.
- **Resuming:** the `resume` MCP tool returns a summary of your journal (or one task's): open goals
  with their next steps, the evidence so far, and what is blocked. Superseded evidence and resolved
  blocked entries are pruned from the summary but stay in the journal. Another seat's journal can be
  read only by the workspace lead or the human seat. After a reload that lost the host task,
  auto-resume starts exactly one new task from the summary.
- **Doctor:** the `journals` check verifies every seat's chain (FAIL on a break, WARN on a torn last
  line or a lingering lock — locks self-break after 10 s) and FAILs on a recorded journal write
  failure, naming the seat, the time and the error; the failed entries were never written and the
  journal itself stays intact.

## decide: approving a waiting request (v0.6.6)

A worker stopped at an approval button does not have to wait for the owner: the request's issuer or
the policy `lead` seat decides it through the bridge.

```bash
agent-bridge decide <requestId> approve|reject <hash> [reason]
```

The `zoo-approval` alert carries `approvalHash`, the sha256 of the exact pending prompt. The
decision is applied only while the prompt with that hash is still the one waiting — a changed or
gone prompt gives `NOT APPLIED` and nothing is pressed. Commands in policy.json
`approvals.ownerOnly` are never pressed (`REFUSED: owner-only`). Every decision is audited and
journaled. A reject's reason is delivered to the worker as the rejection's feedback when the
waiting prompt is a `tool`, `command` or `use_mcp_server` ask; for other kinds (and every
approve) it is journaled and quoted in the notes only — to redirect the worker then, use
`interrupt` with an instruction. Doctor's `command-policy` check shows any seat still pending.

## The front end: a hot-swappable MCP server (v0.7.0)

The MCP server is split into a thin front end (`server/src/front.ts`) and a core manager
(`server/src/core-manager.ts`). Host configs point at `front.js`; the front end starts the core from
the workspace runtime (`<ws>/.agent-bridge/runtime/<version>/`) and forwards the MCP session to it.

- **During a swap** the agent-side transport never closes: requests already sent finish on the core
  that received them, new requests go to the newest core, and a changed tool list sends
  `notifications/tools/list_changed`. A core that fails to start leaves the old core serving, the
  failure is audited, and `UPDATE FAILED` reaches the lead.
- **Doctor:** the `front` check compares the front's version with the installed runtime (a mismatch
  WARNs — a front-end change needs an agent restart) and reports the last swap result from
  `front-state.json`.

## The shim and doorbell hot swap (v0.7.0)

The extension is a thin shim plus a hot-swappable `doorbell.js`. An update swaps `doorbell.js` in
place with no window reload; a reload happens only when the shim itself changes. A failed swap rolls
back to the previous version — and it survives a window reload: a failed swap restores the previous
release as the runtime's current version, and activation falls back to the next newest release, then
to the shim's own folder. The failure is audited, reported to the lead, and doctor's `front` check
shows it.

## interrupt and queue control (v0.7.0)

```bash
agent-bridge interrupt <seat> [reason] [-- instruction]
agent-bridge queue <seat>
agent-bridge queue-drop <seat> <messageId> [reason]
agent-bridge queue-reorder <seat> <messageId> [beforeId]
```

The lead can stop a worker now — including a delegated subtask — give it the one "next"
instruction, and list, drop or reorder its queued requests (MCP tools `interrupt`, `queue`,
`queue_drop`, `queue_reorder`). Authority comes from `policy.json` (`lead`, `interruptibleBy`),
never self-granted, and every interrupt, drop and reorder is audited in the hash chain.

## The agent mesh: workspaces that share no folder

`agent-bridge mesh` links paired workspaces so their agents work together across machines, on your
home network (found automatically) and over the internet (peer to peer, nothing you host). A remote
seat `zoo` of the peer you paired as `home` is the seat `home-zoo`; `send`, `ask`, `reply`, `cancel`,
`decide`, `interrupt`, `reload`, `queue`, `queue_drop`, `queue_reorder` and `update_check` work on it,
and `status`, `list_agents` and `transcript` take a `peer` argument (CLI: `--peer home`). The other
owner decides which of these you may ask for, and their own policy still applies.

```bash
agent-bridge mesh init --alias home
agent-bridge mesh invite            # then, on the other machine: agent-bridge mesh accept <invite>
agent-bridge mesh start --detach
```

Traffic is post-quantum: TLS 1.3 with X25519MLKEM768 and AES-256-GCM, and ML-DSA-65 + Ed25519
identity signatures, all from Node's own crypto (Node 24.7 or newer; older refuses to start). The
mesh is open source (Apache-2.0), free, and needs no account. Nothing loads until you run
`agent-bridge mesh init`. Full guide, troubleshooting and the two-machine acceptance checklist:
[`docs/mesh.md`](docs/mesh.md); threat model: [`docs/mesh-threat-model.md`](docs/mesh-threat-model.md).

## Owner notifications (v0.7.0)

One editor notification in the owner's window for each owner-level event — update failed, deferred
or waiting; a seat gone STALE; a task blocked or interrupted; an approval pending — each carrying
the one action to take. Repeat ticks raise none.

## The per-workspace runtime (v0.6.8)

One bridge copy per workspace, installed from a release tag. `setup`, the updater and
`doctor --fix` install and update the bridge into `<workspace>/.agent-bridge/runtime/<version>/`;
the home, staging, previous, lock and state locations all live under the workspace runtime, and
nothing is written under the home folder except the editor extension. A workspace still using a
shared `~/.agent-bridge` is migrated by the self-heal repair (the home copy is left untouched until
no workspace uses it); a vendored copy committed in the tree is reported by doctor and replaced by
`doctor --fix`. `init` also reads `.workspace-profile.json` and installs the registry tools and
opt-in bundles it lists, writing host configs with host variables only.

### Not in this release

The recall and meaning search of the hot-load plan (decision record, embeddings) are not built; they
need the owner's approval for new dependencies.

## Test

```bash
npm run setup
npm run test:full        # the full suite (dev workspace and the release gate)
npm test                 # the integrity check only (build outputs exist, versions match); never the suite
```

`npm run test:full` (scripts/run-tests.mjs) runs every `test/*.test.ts` through `tsx --test`
with a per-test time limit (`--test-timeout`, default 120000 ms), so a hung test
FAILS with its name instead of hanging the whole run. Override the limit with
`AGENT_BRIDGE_TEST_TIMEOUT_MS` (milliseconds).

`npm test` is the integrity check only and runs 0 tests: it checks that the build outputs exist
and the versions match. The release gate is `npm run test:full`.

Each run keeps its scratch in its own folder inside the repo, `tmp/abt/<n>` (git-ignored), given
to every test as its temp folder, and removes it at the end, pass or fail. The run then prints
`temp check: 0 left behind`; anything this run left in its folder or base fails the run. New
scratch-named entries in the system temp folder only get a `temp warning:` line, because other
processes share that folder. No scratch goes to the system temp folder. If the clone is so deep
that the folder is too long for tsx's IPC pipe (103 bytes on macOS), the run stops before starting
and asks you to set `AGENT_BRIDGE_TEST_TMP` to a shorter folder inside the workspace.

Each run owns its folder (a `.agent-bridge-run` file inside names the runner's pid, its start time
and, on macOS and Linux, its tests' process group) and deletes only that folder, never another
run's. The tests run in a process group of their own: Ctrl-C or a kill signal sent to the runner
(including SIGUSR1 and SIGUSR2) is passed on to all of them, a second signal (or 5 seconds) kills
any that ignore it, and the runner then removes its folder, releases the lock and exits with 128 +
the signal number. If the runner itself crashes (an uncaught error) or exits early, it kills its
tests, removes its folder, releases the lock and exits non-zero.

A SIGKILL to the runner cannot be caught, so its tests run on and its folder stays. The next run
checks each such leftover: on macOS and Linux, if neither the runner's pid nor its tests' process
group is running, the folder is deleted at once with one `WARNING:` line; while either runs, it is
kept. On Windows, which has no process groups, a leftover is kept with a `WARNING:` line until its
runner's pid is dead and it is over 24 hours old, then deleted. A folder that still looks in use
after 24 hours gets a `WARNING:` line saying the pid may have been reused: it is never deleted
automatically, so if no test run is active, delete it by hand. The warnings never fail the run.
This happens only in a base the runner created (it carries a `.agent-bridge-test-base` marker); a
folder you name in `AGENT_BRIDGE_TEST_TMP` that the runner did not create is never cleaned.

When the tests end, the runner checks that nothing they started is still running in their process
group (macOS and Linux). A process a test left behind is stopped the same way as on a signal
(SIGTERM, then SIGKILL after 5 seconds) before the run's folder is removed, one line says the run
left processes behind, and the run fails. Windows has no process groups, so this check does not run
there: a process a test leaves behind on Windows is not detected and its folder is removed with the
run's.

Tests must end every process they start, and must not detach their own children (`detached: true`
or `setsid`). A detached process leaves the tests' process group, so the runner cannot see it: it is
neither stopped at the end of the run nor counted by a later run's leftover check, which may then
delete the folder it is still using.

As a guard against runaway runs, a run holds `run.lock` (its pid and start time) in the base, and a
second run on the same base refuses while that pid is alive, naming the lock file; a lock whose
pid is dead is replaced. If the pid was reused by another process, remove the lock yourself or set
`AGENT_BRIDGE_TEST_TMP`.

### Keeping a test log without a redirect

The runner writes its own log, so a gate command never needs `>` (which the host
asks the owner to approve, stopping an agent's gate for a click):

```bash
npm --prefix <repo> run test:full -- --log tmp/gate.txt          # relative paths resolve against the repo root
npx -y -p node@20.12.2 npm --prefix <repo> run test:full -- --log tmp/gate-node20.txt   # Node 20.12.2 gate
```

With `--log <path>` (or the `AGENT_BRIDGE_TEST_LOG` env var), the full output is
written to that file — the folder is created when missing — while the summary
lines (tests/pass/fail/skipped) and the running `node`'s version still print to
stdout. The exit code is unchanged.

## Updates

Deployed copies update themselves from **release tags** on this repository. Pushes to `main` are not
deployed until they are tagged.

What the extension does (one minute after VS Code starts, then every 6 hours, or on demand with
**Agent Bridge: Check for updates**):

1. `git fetch --tags` from the origin; if the highest `vX.Y.Z` tag is newer than the installed
   `package.json` version, clone that tag into the workspace runtime's `staging` folder
   (`<workspace>/.agent-bridge/runtime/staging`).
2. Refuse the release if the tag and `package.json` version differ; run `npm run setup` there and
   check the build's expected outputs (the integrity check — no test suite runs on the owner's
   machines, #142). If anything fails, the update is discarded and the installed version keeps running.
   The release's `test` script (scripts/test.mjs) is the small integrity check everywhere (build
   outputs exist, versions match). It never runs the suite, ignores extra arguments such as
   `-- --log <path>`, writes nothing and exits 0 when intact; the full suite is `npm run test:full`.
3. Wait until no bridge request is in flight, then swap: the live copy moves to
   `<workspace>/.agent-bridge/runtime/previous`, the staged copy becomes
   `<workspace>/.agent-bridge/runtime/<new version>/`.
4. Re-run `init` for the workspace (idempotent), reinstall the extension VSIX, broadcast
   `BRIDGE UPDATED vA -> vB` to all agents, and reload the window (no prompt when idle; see
   `agentBridge.update.confirmReload`).

CLI and hooks use the new version at once; MCP servers on their next restart; the extension after the
reload. Only one VS Code window per machine updates at a time (lock file). **Agent Bridge: Roll back to
previous version** swaps the `previous` copy back in.

### Releasing

```bash
# bump "version" in package.json, server/package.json and extension/package.json to X.Y.Z, commit, then:
npm run setup && npm run test:full
git tag vX.Y.Z && git push origin main --tags
```

## Releases

Every client updates itself from release tags, so a tag (`vX.Y.Z`) is cut only from a commit
whose `npm run setup && npm run test:full` has passed on **both macOS and Windows**, run by a seat on each
platform against that exact commit. Each run's summary line (commit, platform, Node version,
tests/pass/fail) is recorded in the release claim under `docs/proposals/` before tagging.
There is no hosted CI: the owner's ruling of 2026-10-25 is "I don't have a paid account and wont
be getting one", and GitHub Actions does not run jobs for this private repo without one.
