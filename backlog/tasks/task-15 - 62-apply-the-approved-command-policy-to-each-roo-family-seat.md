---
id: TASK-15
title: '#62: apply the approved command policy to each roo-family seat'
status: Backlog
assignee: []
created_date: '2026-10-29T19:08:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - gh issue 62; CHANGELOG.md 0.6.4
priority: medium
ordinal: 15000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Zoo ignores settings.json after first activation, so the owner-approved command lists must be applied through the task's own configuration at each task start. CHANGELOG lists the core as v0.6.4; this open issue tracks full application per seat (doctor command-policy check shows any seat still pending).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Every roo-family seat has the approved allow/deny command lists applied; doctor shows no pending seat
<!-- AC:END -->
