---
id: TASK-44
title: 'v0.7.0 T4: doorbell writes host events to the journal'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-39
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 4
priority: high
ordinal: 44000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`makeDoorbell` handlers journal host events via `appendJournal` (built mailbox.mjs copy): started → step; delegated → child goal with parent; waiting → blocked {data:{kind}}; completed → done; aborted without delegation → abandoned. Tested end to end with the fake host in `test/doorbell-journal.test.ts`. Plan Task 4 (Stage 1). Note: not listed in commit 1a7ea3d's stage-1 scope (journal, note/resume tools, hook journaling, auto-resume) as given by the lead.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A fake delegated request end to end asserts the entry sequence and parent links
<!-- AC:END -->
