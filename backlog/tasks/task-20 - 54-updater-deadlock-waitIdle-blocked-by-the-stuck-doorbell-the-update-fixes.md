---
id: TASK-20
title: >-
  #54: updater deadlock - waitIdle blocked by the stuck doorbell the update
  fixes
status: Backlog
assignee: []
created_date: '2026-10-29T19:09:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - >-
    gh issue 54; docs/superpowers/briefs/agent-bridge-v062-finish.md items 7 and
    11
priority: high
ordinal: 20000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
waitIdle is blocked by the stuck doorbell the update fixes, so the fix never installs silently. The v0.6.5 updater worktree (7731d56) shipped the v0.6.2 liveness rule and stale-lock takeover; this open issue tracks the remaining deadlock path.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 An update completes even when the only busy seat is the one the update would fix
<!-- AC:END -->
