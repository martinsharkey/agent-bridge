# Field standard: running ADLC on a Backlog.md board

This is the generic board operating standard: columns, roles, ADLC phase
labels, the approval flag, the per-column field requirements, and the
decision (ADR) record format. It assumes a Backlog.md board (version 1.55.x
or compatible) with the `config.yml` fragment in this bundle applied.

The ADLC phases come from two separately cited sources: IBM's ADLC article
(IBM Think, "What is the Agent Development Lifecycle (ADLC)?", Dave
Bergmann, retrieved 2026-10-31,
https://www.ibm.com/think/topics/agent-development-lifecycle-adlc — facts
and URL only under IBM copyright: phases plan, code and build, test and
release, deploy, operate, monitor, with build–test and deploy–operate loops)
and LangChain's agent-development-lifecycle documentation
(https://docs.langchain.com/oss/python/langchain/agent-development-lifecycle)
as a different source.

## Columns

Five standard columns. Each belongs to one of the three status categories
(To Do, In Progress, Done).

| Column | Category | Means | Moved in by | Leaves when |
|---|---|---|---|---|
| Backlog | To Do | Captured, not yet authorised | anyone may create; the lead triages | the lead authorises it (plan gate and dependencies met) |
| To Do | To Do | Authorised, sized, has a brief; ready to pull | lead | a worker claims it (assignee, plus a work request referencing the card) |
| In Progress | In Progress | One named writer working on its own branch | the claiming worker | the worker opens a review and starts the independent review |
| In Review | In Progress | Independent review, then lead verification and merge, then approval if needed | worker | the lead accepts it (and the approver, if flagged) |
| Done | Done (final) | Evidence, review and any approval recorded | lead only | archived at clean-up; never reopened |

## How each state is shown, without a bespoke column

- **Whose turn it is.** The assignee names who must act now. In In Review it
  moves from the reviewer, to the lead, to the approver. Every hand-over
  carries a comment: `HANDOVER: <who> → <who>. Action: <what>. Route: <to Done>.`
- **Blocked.** The `blocked` label keeps the item in its column, with the
  comment `BLOCKED: <reason>. Waiting on: <name>. Next action: <action>.`
  Ordering blocks use dependencies, which the tool computes.
- **Gates and approvals.** The approver is set as assignee and the
  `needs-approval` label is added, with the comment
  `APPROVAL: <what is being decided>. Evidence: <links>. Options: approve / change.`
  The approver answers in a comment in their own words, signed with
  `--comment-author`. The lead then removes the flag and moves the item on.
- **Approver queue (any approver):** filter the board by label
  `needs-approval` plus the assignee.
- **Resolution.** "Won't do" and "Duplicate" get a `resolution-wont-do` or
  `resolution-duplicate` label and a closing comment, then are archived.
  Done with a final summary means Done.
- **Drafts** (native) hold ideas not yet committed to the board.

## Roles

| Role | May | May not |
|---|---|---|
| Owner / approver | approve gates and flagged items; accept packages; change scope | — |
| Lead agent | triage; move to To Do and Done; set and clear flags; merge | approve its own `needs-approval` items or any owner item |
| Worker agent | claim To Do; move its own task to In Progress and In Review; append notes | move to Done; self-approve; edit others' tasks |
| Reviewer subagent | append review comments with author | change status |

Backlog.md has no users or permissions: enforcement comes from git review,
agent tooling tiers, and the lead's sweep. Status and labels record
decisions; they don't grant authority.

## ADLC phases

Every task carries exactly one phase label: `adlc-plan`, `adlc-build`,
`adlc-test-release`, `adlc-deploy`, `adlc-operate`, `adlc-monitor`. Each
phase change inside a package is a gate child task (labels `gate` plus the
phase), assigned to the approver; the next phase's tasks list it as a
dependency, so ready-lists and the dependency graph show them as not ready
until the gate closes. Filter by label to see one phase; use milestone
lanes to see releases.

## Conventions

- **Hierarchy:** release milestone ≈ a release; parent package is typed
  `epic`; child task ≈ story.
- **Priority means something:** High is rare — at most the next package and
  its tasks. Medium for active planned work; Low for the rest.
- **WIP limit:** one major package In Progress, one In Progress task per
  worker. Checked at the lead's sweep; Backlog.md has no column constraints.
- **Card titles:** outcome first, with package and release codes at the
  end, so they aren't cut off.

## Recording a decision (ADR)

Decisions are Architecture Decision Records (ADR), kept as native
Backlog.md Decisions in `backlog/decisions/`. Every decision that changes
scope, design, rules, permissions, data or deletion — owner or delegated —
is recorded before or when it is acted on.

### Frontmatter fields

| Field | Meaning |
|---|---|
| `decided_by` | the accountable role plus a name; never a bare personal name |
| `recorded_by` | the seat handle that wrote the file |
| `authority` | `owner` (binds), `delegated` (binds only within a recorded delegation), or `proposal` (never binds) |
| `delegation` | required when `authority: delegated`; names the owner decision that grants the authority |
| `source` | where it was decided: chat (with date), message id, PR or issue, task comment |
| `tasks` | board ids the decision touches |
| `supersedes` / `superseded_by` | links between an ADR and its replacement |
| `consulted` | the accepted owner decisions checked before deciding |
| `adlc_stage` | the ADLC stage the decision belongs to: `plan`, `build`, `test-release`, `deploy`, `operate` or `monitor` |
| `type` | `decision` (default) or `contradiction` |

### Statuses

`proposed`, `accepted`, `rejected`, `deprecated`, `superseded`. An accepted
ADR's text is never rewritten; a change is a new ADR that names the old one
in `supersedes`, and the old one moves to `superseded` with its text intact.

### Body

- **Context** — the situation that forced a decision.
- **Decision** — the decider's words verbatim, with the date. An agent
  records an owner ruling only as a quote with its source; never invented.
- **Consequences** — what changes as a result.
- **Alternatives** — options considered and rejected, where any.

### Audit trail

Each ADR is committed to git by explicit path with the recorder's handle as
author. Git history plus `source` is the trail. The acting task links the
decision in a comment. An enforcing check fails if an accepted ADR is
missing `decided_by`, `authority`, `source` or `consulted`, or if custom
frontmatter is lost to a CLI update.

## Field standard per column

Every field is set through the native CLI or web UI, never by hand-editing
task Markdown. A hand-written section is invisible to the web board and to
every CLI read of that field; if the words matter, they belong in the field
(`--comment`, `--notes`, `--final-summary`, `--plan`), not in the file.
Worker evidence goes in a native comment with `--comment-author`, so it
shows in the card's comment thread.

The `type` is chosen from the native dropdown (task, epic, bug, chore,
spike, enhancement) — never encoded as a label. Each column's required
fields:

| Column | Required before entering | Checked by |
|---|---|---|
| Backlog | type, title; ADLC label optional until triage | lead triage |
| To Do | type, milestone, one ADLC phase label, assignee, priority; dependencies naming gate children; references to the deliverable brief | lead plan gate |
| In Progress | everything for To Do, plus implementation plan and a claiming note | worker |
| In Review | evidence comment (worker, with author), independent review comment, AC/DoD ticked against recorded evidence | reviewer, then lead |
| Done | final summary for delivered work; all AC and DoD ticked; any owner approval recorded in a comment or a linked ADR | lead only |

Milestones: every task that belongs to a release carries its milestone;
housekeeping tasks outside a release may leave it empty.

## Sweep

The lead sweeps the board at every milestone: move accepted work to Done
the same day; make sure every flagged and blocked item has its comment;
tick acceptance criteria against recorded evidence; and tell the owner, in
one message, what is now waiting on them (the `needs-approval` plus
assignee queue).
