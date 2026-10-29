---
id: TASK-17
title: '#59: interrupt and queue control (remainder beyond the v0.6.5 defect half)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:09:00Z'
labels:
  - adlc-build
milestone: m-1
dependencies: []
references:
  - gh issue 59; docs/superpowers/briefs/agent-bridge-v062-finish.md item 10
priority: medium
ordinal: 17000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The lead can stop a worker's running task including delegated subtasks and control its queue. The v0.6.5 defect half (cancel never reaches a delegated request) is committed (e0eecf4); the interrupt, priority instruction and queue reordering remain open.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Lead can interrupt a running task including subtasks and reorder the queue
<!-- AC:END -->
