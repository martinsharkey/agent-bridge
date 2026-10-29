---
id: TASK-43
title: 'v0.7.0 T6: automatic resume after a reload and at session start'
status: Test
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-42
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 6
  - commit 1a7ea3d (stage 1, as given by the lead; not verified with git)
priority: high
ordinal: 43000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Committed, release gate pending. `restoreInflight` restarts an unfinished request whose host task is gone, with a doorbell task beginning with the resume summary and "You were interrupted; continue from here."; one `RESUMED <message id>` note to the requester; restart waits if the host stack is busy with an owner task; `session-start` prints the seat's open goal. Tested in `test/auto-resume.test.ts`. Plan Task 6 (Stage 1); the lead merges stage 1 to main.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test suite green under Node 24 and Node 20.12 (release gate pending)
<!-- AC:END -->
