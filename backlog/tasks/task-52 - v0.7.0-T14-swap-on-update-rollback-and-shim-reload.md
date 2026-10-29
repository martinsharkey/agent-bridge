---
id: TASK-52
title: 'v0.7.0 T14: swap on update, rollback, and reload only for shim changes'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-51
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 14
priority: high
ordinal: 52000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`extension/updater.js` + shim: after a successful release swap, call `stop()` then the new `start(handover)` — no window reload; on a start failure restart the previous release's `doorbell.js` and broadcast `UPDATE FAILED`; a shim change (sha256 of `extension/extension.js` + `contributes`) reloads the window only when every doorbell is idle and no Claude Code seat is busy (`seatBusy`), then resumes. Tested in `test/shim-update.test.ts` (no reload on doorbell-only release, rollback on failing doorbell, deferred reload while a Claude seat is busy). Plan Task 14 (Stage 4); the lead merges stage 4.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Doorbell-only release swaps with no reload; failing doorbell rolls back; busy-seat reload defers and then happens
<!-- AC:END -->
