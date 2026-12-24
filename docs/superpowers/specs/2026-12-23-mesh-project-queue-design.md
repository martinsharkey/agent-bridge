# Mesh project work queue and approval chain: design

Status: approved by the owner, 2026-12-23; section 8 added after a peer review, 2026-12-24. Written against
v0.7.16 (f49397e).

## Intent

The owner runs many projects at once across paired machines. Each agent must work on one project only. Work should
reach a free worker, run to completion, and get its approvals handled without the owner, as long as it stays inside
the guard rails. A central agent session handles what a local lead cannot.

## Goals

- One project workspace takes work for one repository only.
- A central agent (the hub) sends work items; the project dispatches them to workers without an agent having to
  remember to.
- Safe commands run with no prompt. Other prompts go up a chain: local lead, hub, owner.
- A pending prompt is never approved because time passed.

## Non-goals

- A central approver service that runs with no agent session. The chain names seats, so one can be added later.
- A separate message broker. The bridge's mailbox and queue are the transport.
- Workers other than roo-family hosts (Zoo) in the first release. The allow list is applied only to them
  (`extension/doorbell.js`, `startNewTask` configuration).
- Using or fixing `approval-watch`.

## Anti-goals

- A worker changing a repository its project does not name.
- Anything pushing a base branch such as `main`.
- A second reader of policy, or a second mailbox, beside the ones the bridge has.

## Approaches considered

| | Trade-off |
|---|---|
| A. Written routine only, no bridge code | Usable as soon as the mesh is paired; depends on an agent remembering every step. |
| **B. The bridge runs the queue, agents judge exceptions (chosen)** | Assignment and escalation are mechanical; needs new code and tests. |
| C. A separate message-bus product | Duplicates the mailbox and queue the bridge already has. Ruled out. |

The central approver is an agent session (owner, 2026-12-23: "a central agent is preferable for now").

## Terms

- **Hub**: the workspace of the central agent. Paired with every project workspace.
- **Project workspace**: one folder, one mesh peer, one repository. Separate mailboxes keep projects apart. A
  project worked on from several machines has one such workspace on each, all paired with the hub, which chooses
  where to send each item. This is not a file sandbox; `workers.files: workspace-only` and worktrees remain the limits.

## 1. Project setting

New `policy.json` key, edited only by the owner or by `init`:

```json
"project": { "repo": "<origin url>", "path": "<clone folder, relative to the workspace>",
             "issuers": ["hub-claude"] }
```

The dispatcher refuses an item unless `item.repo`, `project.repo` and `git -C <path> remote get-url origin` are the
same string. A workspace with no `project` key behaves as today.

## 2. Work items

The hub sends an ordinary mesh message to the project's `queue` address (`<alias>-queue`) with subject `work-item`
and a JSON body, parsed with `JSON.parse` and checked field by field like `policy.json`:

`id, repo, base, branch, plan (repo-relative path), test (command), after (ids, optional), assignee (seat id or
name, optional)`

`queue` is a reserved name that no agent can claim. Senders not in `project.issuers` (and not the local lead) are
refused. A repeated `id` is ignored. `branch` must not equal `base`.

State is one file per item, `.agent-bridge/work/<id>.json`: `queued → assigned → review → approved → done-pending-merge → done` (`done` once merged), or `blocked`.
These files are the record. A board task is created per item through the Backlog CLI so people can see it.

## 3. Dispatcher

Runs on the doorbell tick, so the project's VS Code window must be open (workers already need that).

1. Take the oldest **eligible** `queued` item: one whose `after` items are all `done` (merged into `base`, checked with
   `git merge-base --is-ancestor`; only the lead or owner merges), for a free worker (or its `assignee`). Free is
   judged from the dispatcher's own item state, not from the seat heartbeat, which can report a finished request as
   in flight.
2. Fetch, and create the item's worktree and branch from `origin/<base>`.
3. Send the worker a brief built from a fixed template (plan path, test command, worktree), from `queue`.
4. The worker finishes **without committing**. The dispatcher runs the commit gate (section 3a) and sets `review`,
   or `blocked` with the output.
5. On `work_approve`, the worker is told to stage the approved paths and commit. Those commands raise prompts that
   the lead decides, as today. The dispatcher checks that the commit's tree is the approved tree
   (`git rev-parse HEAD^{tree}`), pushes **that branch only**, and sets `done-pending-merge`.

The lead reads the diff and the gate output and calls `work_approve <id>` or `work_reject <id> <reason>` (lead only; a reject puts the item
back to `queued` with the reason added to the next brief). `work_retry <id>` returns a `blocked` item to `queued`.
A retry keeps the item's worktree and branch and adds commits; nothing is force-pushed. `work_list` shows the queue.
`work_cancel <id>`, `work_assign <id> <seat>` and `work_reorder <id> <before>` (lead only) complete the set.
All `work_*` tools run over the mesh, under a new `work` capability.

### 3a. Commit gate (owner, 2026-12-23: strict test rules, then the lead's approval, then the commit)

```json
"project": { "gate": { "commands": ["<test command>"], "testPaths": ["tests/"] } }
```

- The commands are set by the owner in `policy.json`. A work item cannot change or remove them.
- The dispatcher runs them itself in the item's worktree; the worker's report is not evidence. Every one must exit 0.
- **Seen failing:** the dispatcher also runs them on `origin/<base>` plus only the candidate's `testPaths` files.
  At least one must fail. A change with no test change is refused. This needs no reading of test output by code.
- The worker's own subagent review is attached (`rules/worker-commands.md` section 4).
- The lead receives the diff, the file list, the review and the output of both runs, and reads the result lines.
- Approval is tied to the candidate's tree hash, built with `git write-tree` on a temporary index. Any later change
  voids it. Nothing is approved by time.
- A project with no `gate.commands` cannot reach `approved`.

The bridge's run counts as the re-run that the rules require of the lead (my call), so a remote lead can approve.

**Assignment.** With one worker, `policy.lead` is the hub's proxy seat (`hub-claude`). With several, the project has a
local lead as `policy.lead`, and the hub stays in the approval chain. The dispatcher still hands out items; the local
lead reviews them and may set `assignee` or reorder.

### 3b. Workers: no cap (owner, 2026-12-23: "i dont want any hard caps")

No setting limits the number of workers, projects or items in flight.

- Today a window's seat is its host's `defaultSeat`, and its inbox, in-flight, decision and prompt files are all
  named after that seat.
- `agent-bridge worker add <seat>` creates a worker folder inside the project workspace, with the host's MCP config
  (`--agent <seat>`) and a binding file naming the project mailbox and the seat. A VS Code window opened on it
  attaches to the project mailbox as that seat, with its own `seat_` id.
- Only one window at a time runs the dispatcher, chosen with the lock the bridge already has (`withLock`,
  `chain.ts`). Another takes over if it closes.
- Gate runs may overlap. A project whose test commands share something, such as one database, has to make them
  safe to run side by side. The bridge does not serialise them.
- **To prove before building:** that a window on a folder inside the workspace attaches to the parent's mailbox, and
  that two Zoo windows run tasks side by side on one machine.

## 4. Approval chain

Order of handling:

1. The allow and deny lists (`workers.commands`), which exist today. An allowed command raises no prompt.
2. Otherwise the chain:

```json
"approvals": { "ownerOnly": [], "chain": [ {"seat": "claude", "minutes": 5}, {"seat": "hub-claude", "minutes": 15} ] }
```

The alert goes to the first seat. If the same prompt (same hash) is still waiting after `minutes`, it goes to the
next. After the last, the owner is notified and the prompt waits.

`decide` accepts the request's issuer, `policy.lead`, the human, and any chain seat the alert has reached. The
`ownerOnly` list and the main-checkout git guard apply to all of them, unchanged. A reject's reason still reaches the
worker as feedback. With no `chain`, alerts and authority are as today.

**Project clone guard (my call).** Today the main-checkout git guard looks only at the workspace's own repository
(`isGitWriteInMainCheckout`, `gitLayout(ws)`). It is extended to the clone named by `project.path`, and item
worktrees are pinned in the brief. This ships with step 1.

## 5. Mesh changes

- **The hub can decide a dispatched prompt.** Today `decide` routes to a peer only when the request is in the
  caller's own mailbox (`server/src/index.ts`), and dispatched requests never are. `decide` gains a `peer` argument:
  `peer + requestId + hash` is sent to that workspace, which applies its own authority rules. The existing by-seat
  form does not work over the mesh (the peer's schema requires `id`), and is fixed in the same change. This is part
  of step 4, because a chain naming the hub is unusable without it.
- `list_agents` over the mesh returns each seat's `seat_` id (it is omitted today), so the hub can name an assignee.
- The mirrored message carries `approvalHash` (today the field is dropped and the hash survives only in the text).
- New `work` capability for the `work_*` tools. Work items themselves use the existing `message` capability.

Both sides must run the same release.

## 6. Failures

| Case | Result |
|---|---|
| Wrong repository, bad item, unknown sender | Refused, reason sent back to the sender. |
| Hub offline | The mesh holds messages up to 7 days; the local chain keeps working. |
| Project window closed | Items stay `queued`. |
| Worker abandons or is interrupted | `blocked`, lead told. |
| Window reload | State is read from the item files; nothing is dispatched twice. |
| Gate fails | `blocked`, with the output; nothing is committed. |

## 7. Risks the owner accepts

- A paired hub that is a project's lead can approve anything there except `ownerOnly` commands and git writes in the
  main checkout. Put destructive commands in `ownerOnly` and in the deny list.
- A work item carries a test command that a worker will run under the same guard rails as any other command.
- The gate commands run worker-written code without an approval prompt. Only the owner sets them.
- The mesh has not been run on two machines or on Windows (CHANGELOG 0.7.13).

## 8. Rules added after review

These are part of sections 2 to 6 and win where they differ.

**Dispatch and recovery**
- An item is claimed by creating its claim file exclusively, then written as `assigned` with an attempt number,
  **before** the brief is sent. The brief carries id and attempt, and a repeat is dropped. A lock alone does not
  decide a takeover.
- An assigned item with no sign of its worker (window gone, no progress) past a lease moves to `blocked` and the lead
  is told. Time never approves or commits anything.
- No item waits behind a blocked item or a busy assignee unless its `after` names it. There is no retry cap (owner:
  no hard caps); the attempt number is shown to the lead.

**Intake**
- `id` matches `^[a-z0-9][a-z0-9-]{0,63}$`. Lower case only, because macOS and Windows file systems ignore case.
- `plan` is relative, with no `..`, and no symlink leading out. `base` and `branch` must pass
  `git check-ref-format`, must not start with `-`, and `branch` must not already exist on the remote.
- An `after` naming an unknown id or forming a cycle is refused. If a predecessor is cancelled or blocked, the lead
  is told.

**Commit gate**
- The base commit is pinned at assignment and used for every run of that attempt.
- The seen-failing run is repeated once; it must fail both times. It cannot tell a real failure from a broken test
  set-up, so the lead reads that output.
- `gate.protected` lists paths that steer the gate (test configuration, package scripts). A candidate that changes one
  is shown to the lead as such.
- A work item's `test` is a note for the worker, run under the guard rails. The dispatcher never runs it.
- The gate has its own timeout, and quotes every path.
- The tree covers file modes and submodules; ignored files are not part of it. Pushes are fast-forward only.

**Approval chain**
- "This seat was reached" is written to disk before the alert is sent.
- After sleep or a closed window, the chain moves at most one seat per tick.
- A remote `decide` names the peer, request and hash, and all three must match the waiting prompt.

**More tests**
Two dispatchers during a takeover; a crash between claim and send; an `after` cycle; an id or plan that escapes its
folder; a base that moves during the gate; a sleep across a chain step.

## Build order

Each step is usable and released on its own.

0. Prove the mesh: the checklist in `docs/mesh.md`, between a Mac and a Windows machine (Node 24.7 or newer on both).
   Several workspaces on one machine need different `lan.port` values.
1. `project` setting and repository check.
2. Work items, dispatcher, `work_*` tools, commit gate, with one worker per workspace.
3. Per-window worker seats, after the two proofs in 3b.
4. Approval chain, with the hub's remote `decide`.
5. Seat ids and `approvalHash` over the mesh.

## Tests (each seen failing first)

- An item for another repository is refused; the right one is dispatched.
- Two items with `after` run in order; two free workers take two items; a repeated id is ignored.
- A reload mid-item does not dispatch it again.
- Three workers on one workspace have three seats, three inboxes and one dispatcher.
- The dispatcher never pushes `base`.
- The gate refuses: a failing command, tests that pass without the change, a change with no test, a commit whose
  tree differs from the approved one.
- An unanswered prompt moves to the next chain seat after its time; a seat not yet reached is refused; nothing is
  ever approved by time.
- A real two-machine run: item from the hub to a pushed branch, with one prompt decided by the hub.

## Left to the builder

File layout, template wording, tool output shapes, and the default minutes.
