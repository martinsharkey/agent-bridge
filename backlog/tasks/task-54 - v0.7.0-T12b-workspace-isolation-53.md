---
id: TASK-54
title: 'v0.7.0 T12b: workspace isolation (#53)'
status: Plan
assignee: []
created_date: '2026-10-29'
labels:
  - adlc-plan
milestone: m-2
dependencies: []
references:
  - docs/superpowers/plans/2026-10-25-hot-load-and-resume.md Task 12b
  - gh issue 53
  - spec section 11
priority: high
ordinal: 54000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Contain the bridge in the workspace (issue #53, spec section 11): `extension/updater.js` takes home, staging, previous, lock and state from the workspace runtime; `server/src/front.ts` core releaseDir likewise; the `init`/`doctor --fix` config writers write paths through host-expanded variables; `server/src/doctor.ts` FAILs on an out-of-workspace path. Failing tests from spec section 11's list in `test/isolation.test.ts`; the migration of an existing `~/.agent-bridge` is tested with a temp HOME holding a v0.6.x install. Plan Task 12b (added 2026-10-26). Coordinates with TASK-21 (v0.6.6 line, same issue #53, OWNER DECISION on where bridge data lives).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 No bridge path outside the workspace; migration from a v0.6.x ~/.agent-bridge install tested
<!-- AC:END -->
