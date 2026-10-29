---
id: TASK-9
title: 'G: persistent-EPERM test (staging folder never deletable)'
status: Backlog
assignee: []
created_date: '2026-10-29T19:07:00Z'
labels:
  - adlc-test
milestone: m-1
dependencies: []
references:
  - docs/superpowers/briefs/agent-bridge-v061-self-heal.md item G
priority: medium
ordinal: 9000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A test with rmSync injected to throw EPERM on every call (rename still works): the update completes via rename-aside, and later checks keep logging the undeletable aside folders without ever failing or blocking. Deferred from v0.6.2 scope (NOT in scope line 16 of the brief).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Test seen failing first, then passing; aside folders never block an update
<!-- AC:END -->
