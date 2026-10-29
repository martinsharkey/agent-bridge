---
id: TASK-53
title: 'v0.7.0 T15: release v0.7.0'
status: Backlog
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-release
milestone: m-2
dependencies:
  - TASK-52
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 15
  - gh issue 31, gh issue 14
priority: high
ordinal: 53000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Versions 0.7.0 in all three package.json files (version test guards them); CHANGELOG; README sections for the journal, `note`, `resume`, `recall`, the front end and the shim. The lead runs `npm run setup` and `npm test` on macOS under Node 24 and Node 20.12; opstrading runs them on Windows on the same commit; each run is recorded in a v0.7.0 release claim. Tag v0.7.0; close #31 and #14 with evidence. Live acceptance test: the next release after v0.7.0 swaps on every machine with no reload and no lost agent. Plan Task 15.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 v0.7.0 tagged; #31 and #14 closed with evidence; live acceptance test recorded
<!-- AC:END -->
