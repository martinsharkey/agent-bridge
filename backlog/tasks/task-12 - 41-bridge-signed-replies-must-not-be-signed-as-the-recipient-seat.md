---
id: TASK-12
title: '#41: bridge-signed replies must not be signed as the recipient seat'
status: Backlog
assignee: []
created_date: '2026-10-29T19:08:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - >-
    docs/superpowers/briefs/agent-bridge-v062-finish.md NOT-in-scope line; gh
    issue 41
priority: medium
ordinal: 12000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Bridge-generated replies (e.g. CANCELLED) are signed as the recipient seat (shows from: zoo); they must be attributed to the bridge itself. Deferred from v0.6.2 scope.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A bridge-generated reply shows the bridge as its author, never the recipient seat
<!-- AC:END -->
