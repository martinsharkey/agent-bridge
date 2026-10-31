# Onboarding: getting started on the board

Getting started on an ADLC-run Backlog.md board: opening it, reading a
card, the fields, the approval queue, decisions, and worked CLI examples.
Written for humans and agents. The operating rules (columns, roles, ADLC
phases, sweep) live in the field standard (`FIELD-STANDARD.md` in this
bundle); this guide is how to drive the tool.

## Open the board

From the board's repository root:

```text
node <path-to>/backlog.md/cli.js browser --no-open
```

then open the served address. It is a trusted local-machine tool; do not
expose it to a network. The same records are reachable from the CLI and
from the board's MCP server — all three read and write the same files, so
a change made in one appears in the others.

## Read a card

- Web: click the card. Status, type, milestone, labels, assignee,
  description, plan, notes, comments and the AC/DoD checklist are all on
  the card.
- CLI: `task view <id> --plain` for reading, `task view <id> --json` for
  scripts.
- Every card's comment thread is the audit trail: worker evidence, review
  findings, hand-overs, approvals. Read the comments before acting on a
  card.

## How each field is used

| Field | What it is for | Set with |
|---|---|---|
| Status (column) | where the card is in Backlog → To Do → In Progress → In Review → Done | the lead or the claiming worker |
| Type | task, epic (package), bug, chore, spike, enhancement — from the dropdown, never a label | `-t` / the web dropdown |
| Milestone | the release the work belongs to | `-m` |
| Labels | ADLC phase (exactly one per card), `needs-approval`, `blocked`, `gate`, sprint membership | `-l` |
| Assignee | whose turn it is now; for approvals, the approver | `-a` |
| Priority | calibrated: High is rare | `--priority` |
| Dependencies | what must finish first; gate children go here | `--dep` |
| References | links to the deliverable brief and evidence | `--ref` |
| Description / Plan / Notes | what and why / how / progress as you work | `-d`, `--plan`, `--notes` |
| AC / DoD checklist | ticked only against recorded evidence, never to clear a column | `--check-ac`, `--check-dod` |
| Comments | evidence, review findings, hand-overs, approvals — the card's audit trail | `--comment` with `--comment-author` |
| Final summary | the review-ready completion note when work is delivered | `--final-summary` |

Never hand-edit a task's Markdown. A hand-written section does not appear
on the web board or in any CLI read of that field. If the words matter, put
them in the field.

## The approval queue

Cards needing the approver carry the `needs-approval` label with the
approver as assignee. See everything waiting:

```text
cli task list --labels needs-approval -a @<approver> --plain
```

On the web board, filter by label `needs-approval` plus the assignee. Each
such card has an APPROVAL comment saying what is decided, where to read,
and the options. The approver answers in a comment in their own words;
decisions are then recorded in the Decisions register citing the card.
Decide on the board, not in chat.

## Decisions

Decisions that change scope, design, rules, permissions, data or deletion
are Architecture Decision Records kept as native Decisions (`decision
list`, `decision view <id>`). See the field standard for the frontmatter
standard. Agents record an owner ruling only as a verbatim quote with its
source.

## Worked CLI examples

All commands run from the repository root; `cli` below stands for your
pinned Backlog.md CLI entry point.

Claim a card (To Do → In Progress):

```text
cli task edit <id> -a @<worker-handle> -s "In Progress"
cli task edit <id> --notes "claimed by <worker-handle> on branch <branch>"
```

Record evidence where the web board shows it:

```text
cli task edit <id> --comment-author <worker-handle> --comment "Evidence: tests seen failing first, then passing — output linked in the review file."
```

Tick acceptance criteria against recorded evidence (not to clear a
column):

```text
cli task edit <id> --check-ac 1 --check-ac 3
```

Finish: write the final summary, move to In Review, and hand over to the
reviewer:

```text
cli task edit <id> --final-summary "<one-line completion note>"
cli task edit <id> -s "In Review"
cli task edit <id> --comment-author <worker-handle> --comment "HANDOVER: <worker> → reviewer. Action: independent review of the changes. Route: to Done."
```

Approvals: set the approver as assignee, add `needs-approval`, and leave
an APPROVAL comment naming what is decided and where the evidence lives.
The approver decides in a comment; the lead records the ADR.
