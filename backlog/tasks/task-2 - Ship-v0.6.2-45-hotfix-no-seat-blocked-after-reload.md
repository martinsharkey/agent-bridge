---
id: TASK-2
title: 'Ship v0.6.2 #45 hotfix: no seat blocked after reload'
status: Accepted
assignee: []
created_date: '2026-10-29T19:06:00Z'
labels:
  - adlc-release
milestone: m-0
dependencies: []
references:
  - CHANGELOG.md 0.6.2
priority: high
ordinal: 2000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A request re-attached after a reload is released with an INTERRUPTED note when the host shows its task is not running; a restored task that is not running no longer blocks queued requests; an active task is never evicted. Heartbeat on its own timer with inbox states and STALE detection; doorbell logs its build and broadcasts tick errors once.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Shipped as v0.6.2 per CHANGELOG
<!-- AC:END -->
