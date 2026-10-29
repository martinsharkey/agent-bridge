---
id: TASK-50
title: 'v0.7.0 T12: front-end triggers, failure reporting and migration'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-49
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 12
priority: high
ordinal: 50000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`front.ts` watches the installed version file and the `UPDATE APPLIED` broadcast so a version bump triggers exactly one swap; a failed swap broadcasts `UPDATE FAILED` and doctor shows it; doctor reports the front version against the installed version and the last swap result; the `init`/`doctor --fix` config writers point MCP entries at `front.js`, idempotently, with the v0.6.1 self-heal migrating old entries. Tested in `test/front-migrate.test.ts`. Plan Task 12 (Stage 3); the lead merges stage 3 to main.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Version bump triggers exactly one swap; doctor --fix rewrites pre-0.7 entries to front.js and is idempotent
<!-- AC:END -->
