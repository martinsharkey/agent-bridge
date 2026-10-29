---
id: TASK-11
title: 'N/#49: CLI ask waits for the real reply; new wait command'
status: Backlog
assignee: []
created_date: '2026-10-29T19:07:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - docs/superpowers/briefs/agent-bridge-v061-self-heal.md item N; gh issue 49
priority: medium
ordinal: 11000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
CLI ask keeps waiting for the real reply after an alert instead of exiting; new command wait messageId secs; alert subjects come from the registry seats. Deferred from v0.6.2 scope. Related open issue #49.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 ask survives an approval alert and returns the real reply; wait command works; alert subjects from registry seats
<!-- AC:END -->
