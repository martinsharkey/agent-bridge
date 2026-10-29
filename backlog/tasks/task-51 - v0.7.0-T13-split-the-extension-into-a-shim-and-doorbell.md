---
id: TASK-51
title: 'v0.7.0 T13: split the extension into a shim and doorbell.js'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-build
milestone: m-2
dependencies:
  - TASK-50
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 13
priority: high
ordinal: 51000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`extension/doorbell.js` holds everything in today's `activate` after workspace detection (`makeDoorbell`, updater wiring, commands); `extension/extension.js` becomes the shim loading `doorbell.js` from the release folder and calling `start(ctx)`/`stop()`. `stop()` removes every listener it added — first prove the roo-family API supports removal with a Tier B note in agenticsquadtemplate `corpora/vendor/zoo-code/observed/`; if not, guard handlers with a generation counter. Tested in `test/shim.test.ts` (swap during a running fake host task, 10 swaps each event once, approval/delegation waits survive). Plan Task 13 (Stage 4, branch feat/v0.7.0-s4-shim).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A swap during a running fake host task produces exactly one correct reply; effective handler count returns to baseline after stop()
<!-- AC:END -->
