# Changelog

## 0.6.0 (2026-10-25)
- #2 (F1): a release tag is cut only after `npm run setup && npm test` passes on macOS and Windows against the exact commit, with each run recorded in the release claim (hosted CI is not available: owner's ruling 2026-10-25).
- #3 (F2): the updater keeps a real clone — `~/.agent-bridge` is a git checkout, updates are staged in `~/.agent-bridge-staging`, verified (`npm run setup && npm test`), then swapped in atomically; the previous version stays in `~/.agent-bridge-previous` for rollback.
- #4 (F3): `agent-bridge doctor` checks the whole install (environment, versions, MCP configs, alwaysAllow, seats, multi-root, policy, git identity) and says exactly what to fix; exit 1 on any FAIL, `--json` for structured output.
- #21 (F20): estate-unique handles — `policy.json` maps seats to handles, `init --handle <seat>=<handle>` writes them, every message carries `fromHandle`, and `whoami`/`list_agents`/`discover`/the audit trail report them.
- #24 (F7a): the doorbell instruction is policy-driven — `policy.json` (`workers.git`, `workers.shell`, `lead`) states what a seat may do, and `ask`/`send` take a `needs` array that the bridge refuses at once when the recipient's policy forbids it (refusal recorded in the audit trail).
- #25 (F4): `agent-bridge cancel <messageId> [reason]` cancels a request (issuer-only, or any request from the human seat at the terminal): queued requests are dropped; a running one is cancelled through the host only when it is the host's current task; one `CANCELLED` reply; a reload never replays it.
- #27: delegation is not an abort — when a doorbell host (Zoo) hands a bridge request to one of its own subtasks, the requester gets a `delegated to subtask <id>` note instead of a false `ABORTED`, and the real result arrives when the parent task finishes (a parent abort is held briefly in case the delegation event follows it).
- Host registry: no agent is hard-coded — every host is an entry in `hosts/registry.json` (vendor-evidence-cited) or the workspace's `.agent-bridge/policy.json` `hosts` (owner's instruction), and `init --hosts <id>` configures any of them.

Notes:
- Node 20 is no longer supported (end of life 2026-04-30, per docs/vendor/nodejs/schedule.json).
- `policy.json` is JSON, not YAML — the extension ships without node_modules, so nothing must be parsed that `JSON.parse` cannot.

## 0.5.2 (2026-10-24)
- A VS Code reload during a bridge request no longer orphans it: the in-flight request is persisted to `<workspace>/.agent-bridge/inflight-zoo.json`, restored on activation, and replied to when Zoo's task completes — or, if Zoo finished while the bridge was down, detected from Zoo's task history and replied to then (fallback text when the result cannot be read). Zoo API members relied on: `isTaskInHistory`, `getTaskHistoryItem` (docs/zoo-api-observed.md O6–O9).

## 0.5.1
- Maintenance release (see git history).

## 0.5.0
- Maintenance release (see git history).

## 0.4.0
- Maintenance release (see git history).

## 0.3.1
- Maintenance release (see git history).

## 0.3.0
- Maintenance release (see git history).

## 0.2.0
- Initial workspace-scoped mailbox, MCP server, CLI and VS Code doorbell extension.
