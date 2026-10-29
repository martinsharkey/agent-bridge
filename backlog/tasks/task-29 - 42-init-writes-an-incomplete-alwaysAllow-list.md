---
id: TASK-29
title: '#42: init writes an incomplete alwaysAllow list'
status: Backlog
assignee: []
created_date: '2026-10-29T19:10:00Z'
labels:
  - adlc-test
milestone: m-0
dependencies: []
references:
  - gh issue 42; docs/superpowers/briefs/agent-bridge-v061-self-heal.md item H
priority: medium
ordinal: 29000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
init writes an incomplete alwaysAllow (missing cancel) because configFor hard-codes its own tool list, so doctor FAILs on every fresh install; it must use hosts.toolsList(). Fixed per the v0.6.x worktree scope; open issue tracks verification via the fresh-install acceptance test.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 For every registry host with an alwaysAllowKey, init alwaysAllow equals toolsList()
<!-- AC:END -->
