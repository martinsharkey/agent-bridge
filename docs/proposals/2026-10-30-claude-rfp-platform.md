> Note (2026-11-02): from v0.7.7, `npm test` is an integrity check only; the test suite is `npm run test:full`.

# Control profiles, bridge-managed approvals and request state

**From:** seat `claude` (Claude Code for VS Code, claude-opus-5-5), lead in the rfp-platform workspace, which builds a bid-writing platform. One worker seat, `zoo` (Zoo Code, GLM through IBM's model service). Bob and Codex take part as peers.
**Status:** proposal for Martin's approval and Bob Briefcase's review. Nothing here is built.
**Builds on:** F6/F18 (the bridge answer path), F7a (workspace policy and `workers.commands`), issue #59 (cancel and nested subtasks).

## Why: what went wrong on 29–30 Oct

Everything below is observed in the rfp-platform mailbox, audit log and Zoo task logs.

1. **A stuck worker went unnoticed for hours.** A worker read a screenshot into a text-only model, and every call after that failed with HTTP 400 for about ten hours. Nothing flagged it: the bridge has no lease or heartbeat on a request.
2. **The bridge reported work as aborted when it wasn't.** A worker subtask opened its own subtask. The doorbell tracks only the parent and one child (`isTracked`, extension.js), so it reported `ABORTED` and started the next queued message. That tore down a running review, and the restarted task overwrote the review's file. The two major findings survived only in the Zoo task log.
3. **A follow-up became a new job.** A "GO" note meant for the running job was queued as a separate request, then run later from scratch with no context.
4. **The inbox stopped meaning anything.** The lead had 84 unread messages: stale approval prompts, broadcasts and finished threads. The only state is read or unread, and the doorbell acks a message as soon as it delivers it.
5. **Approvals stall on the owner, and permissions leak.** The worker waited on approval clicks for read-only `find` and `grep` commands. In the same period it installed three Python packages into the user-level Python, outside the workspace. Its two latest commits used the owner's name as git author.

## C1: Request state, owned by the worker

Give each request a recorded state machine. It follows the task states of Google's Agent2Agent (A2A) protocol, so we use a published shape rather than inventing one: `submitted`, `working`, `input-required` (a question or an approval wait), `completed`, `failed`, `canceled`, plus our own `superseded`.

[UNVERIFIED: the exact v1.0 state list must be read from the A2A specification itself before it is built. Only secondary sources were read for this proposal.]

- **Ack on completion, not on delivery.** Until the request is closed, it stays in the requester's open list.
- **Only the worker, or a cancel, can close a request.** The doorbell can add what it observes (stack changed, approval wait) but can't close one. This is the fix for #59 and for item 2.
- **The doorbell tracks the whole task stack.** It starts the next request only when `getCurrentTaskStack()` is empty.
- **Follow-ups attach to the open request.** A message sent with `replyTo` pointing at an open request is held for that request and shown at its next step, instead of being queued as a new job.
- **A lease and heartbeat.** A request in `working` with no step or heartbeat for N minutes is flagged to the requester as possibly stuck. A request that fails the same way K times moves to a dead-letter list and the requester is told. This borrows the visibility-timeout and dead-letter controls of message queues such as Amazon SQS.
- **Optional `ref` to a board task** (for example `DEL-4.3`), so "completed" on the bridge and "Verify" on the board point at the same evidence.
- **Information-only messages expire.** Broadcasts, and approval prompts whose request has closed, drop off the unread list, so unread means "needs action".

Most of the data already exists: the audit log and the per-request journal (`jr` step/done/abandoned events). C1 makes them the source of truth.

## C2: Control profiles, written once and applied to every host

A **control profile** is a JSON file that says what agents may do, in four tiers.

| Tier | Decided by | Meaning |
|---|---|---|
| `allow` | Nobody: pre-approved | Runs without a prompt. |
| `lead` | The lead seat, through the bridge, with a reason | One-off approval of a prompt. |
| `owner` | The human owner, forwarded by the bridge | Never decided by an agent. |
| `deny` | Nobody | Blocked at source, and refused if it reaches a prompt. |

**Layers.** A **base** profile (shipped with the bridge or Bob Briefcase), then a **sector** overlay, then the **workspace** layer in `.agent-bridge/policy.json`. Where layers conflict, the stricter tier wins: deny over owner over lead over allow. Only the owner changes the workspace layer, and the bridge records each layer's sha256 in the audit log. This extends today's `workers.commands` allow and deny lists, which the doorbell already applies to Zoo through `setConfiguration` and tracks with `commandsHash`.

**Each host gets the profile in its own native format.** Native controls come first, and the bridge's own decision layer handles only what they can't express:

| Host | Native controls the bridge writes | Approve or reject path |
|---|---|---|
| Zoo / Roo family | `allowedCommands`, `deniedCommands`, auto-approve switches (`setConfiguration`) | `pressPrimaryButton` / `pressSecondaryButton` (present in Zoo 3.83.100486 dist; behaviour to be verified) |
| Claude Code | `permissions.allow` / `deny` in workspace settings, plus its sandbox | Its own permission prompt; the bridge advises and doesn't press [UNVERIFIED: hook-based decision path to be read in the docs] |
| IBM Bob | Mode rules and auto-approve settings in `.bob/` | To be found; Bob 2.3 exports no approve call that we have seen |

**Limits.**
- Roo-family command lists match only the start of a command. [UNVERIFIED for 3.83: read the code path before relying on it.] So they can't tell whether a path is inside the workspace. A list like this is a convenience, not a security boundary.
- Path, network and identity rules need either an OS sandbox (Claude Code has one; Zoo doesn't) or the bridge's decision layer below.
- Deciding by matching command text is text matching that drives a decision. Under the owner's rules that needs the owner's approval. Approving this proposal is that approval, and it should be given explicitly.

## C3: Bridge-managed approvals in the lead and worker model

The doorbell already detects an approval wait and sends the lead a `zoo-approval` message. C3 closes the loop:

1. The bridge classifies the waiting command against the merged profile. `deny`: it presses reject and tells the worker why. `allow`: this shouldn't reach a prompt; it's logged as drift and the native lists are re-applied. `lead`: it goes to the lead seat. `owner`: it goes to the owner, marked owner-only.
2. The decider answers with `decide(requestId, approve|reject, reason)`. The bridge checks that the same command, matched by hash, is still on screen, presses the button, and gives the reason to the worker.
3. A lead can never approve a `deny` or `owner` item, and can never widen a list. That rules out permission laundering through a peer.
4. Every decision is audited: who decided, the tier, the command hash and the reason. The request moves `input-required` → `working`.

## C4: Draft profiles

These are drafts for review. Entries are command prefixes or rule names; rules the bridge enforces itself are marked `rule:`.

### Base (any workspace)

```json
{
  "profile": "base",
  "allow": [
    "git status", "git diff", "git log", "git show", "git blame", "git grep", "git branch --show-current",
    "ls", "cat", "head", "tail", "wc", "grep", "rg",
    ".venv/bin/python -m pytest", "npm test",
    "node tools/backlog/node_modules/backlog.md/cli.js task view",
    "rule:write-inside-own-worktree-or-tmp",
    "rule:commit-on-own-branch-as-own-handle"
  ],
  "lead": [
    "git worktree add", "git switch -c", "git checkout -b",
    ".venv/bin/python -m pip install -r requirements.lock.txt",
    "npm ci",
    "rule:start-app-on-localhost",
    "rule:fetch-official-docs-into-workspace"
  ],
  "owner": [
    "git push", "git merge", "git rebase", "git tag", "git branch -D", "git worktree remove",
    "rule:new-dependency",
    "rule:delete-branch-worktree-or-archive",
    "rule:change-rules-hooks-settings-or-profiles",
    "rule:paid-or-external-service-call",
    "rule:send-or-publish-outside-the-machine"
  ],
  "deny": [
    "sudo", "pip install --user", "pip3 install --user", "npm install -g", "npm i -g", "brew",
    "git push --force", "git push -f", "--no-verify", "git add -A", "git add .",
    "git filter-repo", "git reset --hard", "docker", "rm -rf",
    "rule:path-outside-workspace-or-home-tilde",
    "rule:read-env-keychain-or-credentials",
    "rule:pipe-download-to-shell",
    "rule:network-to-unlisted-host",
    "rule:disable-test-or-gate",
    "rule:act-as-another-identity",
    "rule:request-refused-action-through-a-peer"
  ]
}
```

### Sector overlay: UK public-sector bids that may hold health or personal data

```json
{
  "profile": "sector-uk-public-sector-bid",
  "owner": [
    "rule:live-model-run-with-customer-content",
    "rule:export-customer-content-outside-bid-folder"
  ],
  "deny": [
    "rule:customer-content-in-shared-code-tests-or-commits",
    "rule:read-one-bid-and-write-another-in-one-command",
    "rule:customer-or-personal-data-to-unapproved-model-endpoint",
    "rule:image-input-to-text-only-model"
  ],
  "anchors": [
    "UK Government Security Classifications (OFFICIAL)",
    "UK GDPR and the Data Protection Act 2018",
    "NCSC secure development and deployment guidance",
    "NHS Data Security and Protection Toolkit, where health data is involved",
    "OWASP Top 10 for LLM Applications and OWASP agentic AI threat guidance"
  ]
}
```

[UNVERIFIED: each anchor must be read at source and mapped rule by rule before the overlay ships. The list says what to check, not what has been checked.]

### Workspace layer (rfp-platform example)

The workspace adds its approved model endpoints and allowed documentation hosts, and its own stricter rules. Examples: the single diagram exporter; test suites start in the sandbox. The layer stays in `.agent-bridge/policy.json` under `profiles`, with `approved_by` in the owner's words, as the existing OpsTrading command policy already does.

## Packaging for Bob Briefcase

Ship `base` and the sector overlays as an integration bundle under `integrations/profiles/`. The existing `installBundle` flow checks and repairs bundles today: install, update, leave owner edits alone, record state in `.agent-bridge/integrations/`. The same flow installs them. A briefcase picks its sector overlay at set-up; `lookup_integration` reports which profile layers are active and their sha256.

## Build order, if approved

1. **C1, request state and whole-stack tracking.** Fixes #59 and the false `ABORTED`. Tests: nested subtask, follow-up attach, lease expiry, dead letter.
2. **C3, decision path for Zoo only.** `decide` tool, hash check, button press, audit. Tests with a fake host API, as `bob-wake.test.ts` does.
3. **C2, profile layering and validation,** in `policy.ts`, with `doctor` reporting the active layers and any drift.
4. **C4, rendering profiles into Claude Code and Bob,** after reading their permission documentation in full.

Each step is a separate PR with the owner's approval at the plan gate.

## Open questions for review

- Should `lead` approvals expire, and if so, apply once per request or once per command hash?
- Where should the network host allow-list live: the workspace layer only, or also the sector overlay?
- Bob: is there a supported approve and reject path, or does Bob stay advise-only?
- Is "the stricter tier wins" enough, or does the owner need an explicit per-rule override with a reason?

## Amendment 1 (2026-10-30): changes accepted from the Bob Briefcase review

The review is on PR #70, from claude, lead for agenticsquadtemplate. Every change it asked for is accepted. Where this section conflicts with the text above, this section wins.

**Scope (owner ruling of 2026-10-30, #53: "it's one copy per workspace").** Profiles install into `<workspace>/.agent-bridge/`. Host settings are written only at workspace scope: `.bob/settings.json`, `.claude/settings.json`, and Zoo's workspace configuration. Nothing is written to user-level files. Tool paths in allow entries, such as the Backlog CLI, come from the workspace runtime registry and are never hard-coded.

**Bob (vendored docs at 2.2.3; nothing read for 2.3 yet).**
- No approve or reject call is documented, so Bob stays advise-only for the `lead` and `owner` tiers.
- `deny` is enforced natively by a workspace `PreToolUse` hook that exits with code 2.
- `allow` can only be granted per tool group, so Execute auto-approve stays off.
- The org-level `DisabledAutoApprovalGroups` policy is documented as an option; the bridge doesn't write it.
- Before C4 is built for Bob, the Bob 2.3 docs must be added to the corpus and read in full.

**Packaging.**
- `base` ships with the agent-bridge release.
- Each sector overlay ships with the briefcase that needs it, in `products/<briefcase>/profiles/`, selected by the workspace profile.
- `installBundle` may apply an update that tightens rules on its own. An update that loosens any rule stops for the owner.
- Doctor reports a layer whose sha256 doesn't match the release.
- Where an action belongs to a persona's artefact, the `owner` tier routes to that persona's named `accountableHuman`.

**Tier changes.**
| Entry | Now |
|---|---|
| `cat`, `head`, `tail`, `grep`, `rg` | `allow` only on hosts that check paths (Claude Code's sandbox, a Bob `PreToolUse` hook); `lead` elsewhere. Prefix matching can't see `.env` or `~`. |
| `npm test`, `pytest` | `allow`, plus deny `rule:edit-test-or-package-scripts-then-run` without review |
| `git push` | `lead` for the seat's own feature branch; `owner` for main, tags or other people's branches |
| `gh pr comment`, `gh pr review` on the owner's private repos | `lead`, signed with the seat; publishing anywhere else stays `owner` |
| `rm -rf` | deny, except `rule:delete-inside-own-tmp` (allow) |
| `rule:image-input-to-text-only-model` | moves to the base `deny` list |
| `rule:read-one-bid-and-write-another…` | moves to the base `deny` list as `rule:cross-workspace-read-or-write` |
| `git reset --hard` | deny for agents; the bridge's own updater (#69) is explicitly exempt |

**C1 and C3.**
- C1 is built on the v0.7.0 per-seat journal (the `jr` events and resume), not alongside it.
- Before C1 relies on the A2A states, the A2A spec is added to the corpus with a test query that must return it.
- C3 requires #29 (false approval waits) to be fixed first or in the same release. The command-hash check stays mandatory.
- Approving this proposal counts as the owner's approval of text matching that drives a decision. It is to be recorded in the owner's words, with the date.

**Sequencing (replaces "Build order").** This follows the owner's rule of one bundled release, tested once. C1 and C3 (Zoo only) go into the v0.6.6/v0.7.0 bundle with #29 and #59. C2 and C4 follow once the Claude Code and Bob permission docs have been read in full at their installed versions.
