---
id: TASK-26
title: >-
  #45: doorbell silently stops reading its inbox after a reload with an open
  task
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - >-
    gh issue 45; CHANGELOG.md 0.6.2;
    docs/superpowers/briefs/agent-bridge-v062-finish.md NOT-in-scope line 16
priority: high
ordinal: 26000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The doorbell stops reading its inbox while the host has an open task after a reload; agents still shows the seat live; wake zoo is a silent no-op. The v0.6.2 hotfix shipped the restored-idle release rule (CHANGELOG 0.6.2); the open issue tracks the remaining silent-stop path and the wake no-op.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A reloaded seat with an open host task either delivers or reports its inbox state; wake prints the state and exits non-zero when nothing can wake it
<!-- AC:END -->
