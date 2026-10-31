---
id: doc-2
title: ADR template — recording a decision
type: guide
---

Decisions are Architecture Decision Records (ADR), kept as native Backlog.md Decisions in `backlog/decisions/`. Every decision that changes scope, design, rules, permissions, data or deletion — owner or delegated — is recorded before or when it is acted on. Copy this document's structure into each new decision file (or use `backlog decision create`).

## Frontmatter fields

| Field | Meaning |
|---|---|
| `decided_by` | the accountable role plus a name, e.g. `Product Owner`; never a bare personal name |
| `recorded_by` | the seat handle that wrote the file |
| `authority` | `owner` (binds), `delegated` (binds only within a recorded delegation), or `proposal` (never binds) |
| `delegation` | required when `authority: delegated`; names the owner decision that grants the authority |
| `source` | where it was decided: chat (with date), bridge message id, PR or issue, task comment |
| `tasks` | board ids the decision touches |
| `supersedes` / `superseded_by` | links between an ADR and its replacement |
| `consulted` | the accepted owner decisions checked before deciding |
| `adlc_stage` | the IBM ADLC stage the decision belongs to: `plan`, `build`, `test-release`, `deploy`, `operate` or `monitor` |
| `type` | `decision` (default) or `contradiction` |

## Statuses

`proposed`, `accepted`, `rejected`, `deprecated`, `superseded`. An accepted ADR's text is never rewritten; a change is a new ADR that names the old one in `supersedes`, and the old one moves to `superseded` with its text intact.

## Body sections

- **Context** — the situation that forced a decision.
- **Decision** — the decider's words verbatim, with the date. An agent records an owner ruling only as a quote with its source; never invented.
- **Consequences** — what changes as a result.
- **Alternatives** — options considered and rejected, where any.

## Contradictions

A contradiction found by any seat, reviewer or check is recorded as its own register entry, with `type: contradiction`. The entry records what conflicts with what, the entries consulted, and who spotted it. It is never fixed or left alone silently. The entry stays `proposed` until a way forward is agreed; where an owner decision is involved, the owner agrees the way forward. The agreed outcome is recorded as an accepted entry, which supersedes any entry it changes.

## Audit trail

Each ADR is committed to git by explicit path with the recorder's handle as author. Git history plus `source` is the trail. The acting task links the decision in a comment.
