---
id: doc-1
title: How this board works
type: guide
---

Board operating guide for a Backlog.md board run on the standard model: five columns, flags instead of extra columns, IBM ADLC phase labels, and an ADR decisions register. Published as a Backlog.md Document so it is one click away in the sidebar.

## Columns

Five standard columns. Each belongs to one of the three status categories (To Do, In Progress, Done).

| Column | Category | Means | Moved in by | Leaves when |
|---|---|---|---|---|
| Backlog | To Do | Captured, not yet authorised | anyone may create; the lead triages | the lead authorises it (plan gate and dependencies met) |
| To Do | To Do | Authorised, sized, has a brief; ready to pull | lead | a worker claims it (assignee, plus a bridge request that names the task id) |
| In Progress | In Progress | One named writer working on its own branch | the claiming worker | the worker opens a PR and starts the independent review |
| In Review | In Progress | Independent review, then lead verification and merge, then approval if needed | worker | the lead accepts it (and the approver, if flagged) |
| Done | Done (final) | Evidence, review and any approval recorded | lead only | archived at clean-up; never reopened |

## How each state is shown, without a bespoke column

- **Whose turn it is.** The assignee names who must act now. In In Review it moves from the reviewer, to the lead, to the approver. Every hand-over carries a comment: `HANDOVER: <who> → <who>. Action: <what>. Route: <to Done>.`
- **Blocked.** The `blocked` label keeps the item in its column, with the comment `BLOCKED: <reason>. Waiting on: <name>. Next action: <action>.` Ordering blocks use dependencies, which the tool computes (`task list --ready`, Statistics → Project Health).
- **Gates and approvals.** The approver is set as assignee and the `needs-approval` label is added, with the comment `APPROVAL: <what is being decided>. Evidence: <links>. Options: approve / change.` The approver answers in a comment in their own words. The lead then removes the flag and moves the item on.
- **Approver queue (any approver):** `task list --labels needs-approval -a @<approver> --plain`. On the web board it is the label filter `needs-approval` plus the assignee filter.
- **Resolution.** "Won't do" and "Duplicate" get a `resolution-wont-do` or `resolution-duplicate` label and a closing comment, then are archived. Done with a final summary means Done.
- **Drafts** (native) hold ideas not yet committed to the Backlog.

## Roles

| Role | May | May not |
|---|---|---|
| Owner / approver | approve gates and flagged items; accept packages; change scope | — |
| Lead agent | triage; move to To Do and Done; set and clear flags; merge | approve its own `needs-approval` items or any owner item |
| Worker agent | claim To Do; move its own task to In Progress and In Review; append notes | move to Done; self-approve; edit others' tasks |
| Reviewer subagent | append review comments with author | change status |

Backlog.md has no users or permissions: enforcement comes from git review, agent-bridge tiers, and the lead's sweep. Status and labels record decisions; they don't grant authority.

## ADLC phases

Every task carries exactly one phase label: `adlc-plan`, `adlc-build`, `adlc-test-release`, `adlc-deploy`, `adlc-operate`, `adlc-monitor`. Each phase change inside a package is a gate child task (labels `gate` plus the phase), assigned to the approver; the next phase's tasks list it as a dependency, so `--ready` and the dependency graph show them as not ready until the gate closes. Filter by label to see one phase; use milestone lanes to see releases.

## Conventions

- **Hierarchy:** release milestone ≈ Jira release; parent package (WP) is typed `epic`; child task ≈ story.
- **Priority means something:** High is rare — at most the next package and its tasks. Medium for active planned work; Low for the rest.
- **WIP limit:** one major package In Progress, one In Progress task per worker. Checked at the lead's sweep; Backlog.md has no column constraints.
- **Card titles:** outcome first, with WP and R codes at the end, so they aren't cut off.
- **The owner's starting page:** Milestones (release progress) and Statistics (blocked list, recent updates), with the approval queue as a saved filter.

## Sweep

The lead sweeps the board at every MILESTONE: move accepted work to Done the same day; make sure every flagged and blocked item has its comment; tick acceptance criteria against recorded evidence; and tell the owner, in one message, what is now waiting on him (the `needs-approval` + assignee queue).
